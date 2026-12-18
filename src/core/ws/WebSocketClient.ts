import { calculateTokenRefreshTime } from './tokenRefresh';
import WebSocket, { type RawData } from 'ws';
import { type BaseClient } from '../BaseClient';
import { ConfigurationError } from '../errors';
import { isRecoverableRedactedFrame, redactedFrameMayRejectToken } from './redactedFrame';
import { WebSocketErrorUtils } from './WebSocketErrorUtils';

/** Handle returned from a WebSocket connection, used to check status and disconnect. */
export interface WebSocketSubscription {
  /** Closes the WebSocket connection and cleans up resources. */
  readonly close: () => void;
  /** Returns true if the WebSocket is currently open. */
  readonly isConnected: () => boolean;
  /** Returns the raw WebSocket readyState value. */
  readonly getConnectionState: () => number;
  /**
   * Stops reading inbound frames, and suspends the idle timeout, until `resume` is called. Frames the socket has
   * already read may still be delivered. A consumer that falls behind uses it to push back on the server instead of
   * buffering.
   */
  readonly pause?: () => void;
  /** Resumes reading inbound frames after `pause` and restarts the idle timeout. */
  readonly resume?: () => void;
}

/** Callbacks for WebSocket lifecycle events. Only `onMessage` is required. */
export interface WebSocketHandlers<Message> {
  readonly onOpen?: () => void | Promise<void>;
  /**
   * Called with each frame parsed as JSON. `rawText` is the frame exactly as received (UTF-8), for a consumer that must
   * keep what the server sent rather than its `JSON.parse` value.
   */
  readonly onMessage: (msg: Message, rawText?: string) => void | Promise<void>;
  readonly onError?: (err: Error) => void | Promise<void>;
  readonly onClose?: (code: number, reason: string) => void | Promise<void>;
}

/** Converts an unknown error to an Error instance */
function toError(value: unknown): Error {
  if (value instanceof Error) {
    return value;
  }
  return new Error(typeof value === 'string' ? value : String(value));
}

/** Options for WebSocket token refresh lifecycle. */
export interface WebSocketOptions {
  /**
   * Close the socket when no message arrives for this many milliseconds. The timer starts when the socket opens and
   * resets on every inbound message, so it detects a peer that completed the handshake and then went silent. Omit it,
   * or pass `0`, to wait indefinitely (the default for long-lived subscriptions).
   */
  readonly idleTimeoutMs?: number;

  /**
   * Called when the token is about to expire and refresh is scheduled. Use this to prepare for reconnection (e.g.,
   * track current offset for resumption).
   */
  readonly onTokenExpiring?: () => void | Promise<void>;

  /**
   * Called when token refresh timer fires. The WebSocket will close after this callback returns, and the caller should
   * initiate a new connection with a fresh token. Returns the close code and reason. `signal` aborts when this socket
   * is replaced by an authorization retry, so the hook must not clear a newer token.
   */
  readonly onTokenRefreshNeeded?: (
    signal?: AbortSignal
  ) => { code?: number; reason?: string } | void | Promise<{ code?: number; reason?: string } | void>;
}

export { calculateTokenRefreshTime } from './tokenRefresh';

/**
 * Minimal WebSocket helper that:
 *
 * - Upgrades http(s) URL to ws(s)
 * - Auth via Authorization header (standard approach)
 * - Uses 'daml.ws.auth' subprotocol
 * - Sends an initial request message
 * - Dispatches parsed messages to user handlers
 *
 * One authorization recovery per connect: a handshake 401, or a redacted security-sensitive error frame that arrives
 * before any data frame and is not gRPC PERMISSION_DENIED, refreshes the bearer token and opens the socket once more.
 * That attempt is not delivered. The next failure, of either shape, is reported. A second frame that still looks
 * unauthenticated drops the replacement token so the next connect does not reuse it. A permission denial is not
 * refreshed: the token was accepted.
 */
// Node's setTimeout silently clamps larger delays to 1ms, which would fire the idle timer almost immediately.
const MAX_IDLE_TIMEOUT_MS = 2_147_483_647;

/** Close reason reported when a token refresh fails and the failed socket's own close was not delivered. */
const AUTHORIZATION_RETRY_CLOSE_REASON = 'WebSocket authorization retry failed';

type UnauthorizedRetryReason = 'handshake_401' | 'redacted_error_frame';

interface LiveSocket {
  readonly socket: WebSocket;
  readonly disarm: () => void;
  readonly pause: () => void;
  readonly resume: () => void;
  /** This socket has failed. Later frames must not be delivered or start another recovery. */
  readonly markFailed: () => void;
}

export class WebSocketClient {
  constructor(private readonly client: BaseClient) {}

  public async connect<RequestMessage, InboundMessage>(
    path: string,
    requestMessage: RequestMessage,
    handlers: WebSocketHandlers<InboundMessage>,
    options?: WebSocketOptions
  ): Promise<WebSocketSubscription> {
    const idleTimeoutMs = options?.idleTimeoutMs ?? 0;
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 0) {
      throw new ConfigurationError('WebSocket idleTimeoutMs must be a non-negative finite number');
    }
    if (idleTimeoutMs > MAX_IDLE_TIMEOUT_MS) {
      throw new ConfigurationError(`WebSocket idleTimeoutMs must not exceed ${MAX_IDLE_TIMEOUT_MS}`);
    }
    const baseUrl = this.client.getApiUrl();
    const wsUrl = this.buildWsUrl(baseUrl, path);
    const initialToken = await this.client.authenticate();
    const owner = this;

    const logger = this.client.getLogger();
    const reportAuxiliaryFailure = (message: string, context: Record<string, unknown>): void => {
      try {
        logger?.error?.(message, context);
      } catch {
        // A failing logger cannot report its own failure.
      }
    };
    const log = (event: string, payload: unknown): void => {
      if (!logger) return;
      try {
        void Promise.resolve(logger.logRequestResponse(wsUrl, { event, requestMessage }, payload)).catch(
          (err: unknown) => {
            reportAuxiliaryFailure('WebSocket request/response logging failed', {
              event,
              error: toError(err).message,
            });
          }
        );
      } catch (err) {
        // Request/response logging is auxiliary and must not change WebSocket delivery semantics.
        reportAuxiliaryFailure('WebSocket request/response logging failed', {
          event,
          error: toError(err).message,
        });
      }
    };
    const runCallback = async (
      callback: () => void | Promise<void>,
      onFailure: (error: Error) => void,
      onSuccess?: () => void
    ): Promise<void> => {
      try {
        await callback();
        onSuccess?.();
      } catch (err) {
        onFailure(toError(err));
      }
    };
    const observeCallback = (
      callback: () => void | Promise<void>,
      onFailure: (error: Error) => void,
      onSuccess?: () => void
    ): void => {
      void runCallback(callback, onFailure, onSuccess).catch((err: unknown) => {
        reportAuxiliaryFailure('WebSocket callback failure handling failed', { error: toError(err).message });
      });
    };
    const notifyError = (error: Error): void => {
      const { onError } = handlers;
      if (!onError) return;
      observeCallback(
        (): void | Promise<void> => onError(error),
        (err) => {
          reportAuxiliaryFailure('WebSocket onError handler failed', {
            error: err.message,
            originalError: error.message,
          });
        }
      );
    };
    const notifyClose = (code: number, reason: string): void => {
      const { onClose } = handlers;
      if (!onClose) return;
      observeCallback(
        (): void | Promise<void> => onClose(code, reason),
        (error) => {
          reportAuxiliaryFailure('WebSocket onClose handler failed', { error: error.message });
        }
      );
    };

    // Use standard WebSocket auth pattern:
    // - JWT in Authorization header
    // - Application protocol in subprotocol (daml.ws.auth)
    const protocols: string[] = ['daml.ws.auth'];
    let userClosed = false;
    let current: LiveSocket | undefined;
    // One recovery for this connect, whether the failure is a handshake 401 or a redacted frame.
    let authRecoveryUsed = false;
    // True from the moment the failed socket is dropped until the replacement is installed.
    let authRetryPending = false;
    // The caller asked to pause reading. A replacement socket starts paused too.
    let callerPaused = false;
    let openedNotified = false;
    // The caller has already been told this subscription failed. Do not open or deliver anything else.
    let subscriptionFailed = false;
    let proactiveRefreshAbort: AbortController | undefined;
    // Set once a frame is handed to onMessage. A later redacted frame is not replayed: the caller already has data.
    let deliveredMessage = false;

    const failRetry = (reason: UnauthorizedRetryReason, err: unknown): void => {
      authRetryPending = false;
      const error = toError(err);
      reportAuxiliaryFailure('WebSocket authorization retry failed', { reason, error: error.message });
      if (userClosed || subscriptionFailed) return;
      subscriptionFailed = true;
      notifyError(error);
      // The failed socket was closed without delivering onClose, so the caller still learns that it ended.
      notifyClose(1006, AUTHORIZATION_RETRY_CLOSE_REASON);
    };

    const dropRejected = (rejectedToken: string): void => {
      try {
        owner.client.invalidateRejectedToken(rejectedToken);
      } catch (err) {
        reportAuxiliaryFailure('WebSocket rejected-token invalidation failed', { error: toError(err).message });
      }
    };

    /**
     * Refresh `rejectedToken` and open one replacement socket. Started synchronously so a concurrent authenticate()
     * joins this refresh. The replacement is not opened after `close()`.
     */
    function retryWithFreshToken(rejectedToken: string, reason: UnauthorizedRetryReason): void {
      // A proactive refresh that is already inside its hook must not clear the token this recovery is about to fetch.
      proactiveRefreshAbort?.abort();
      proactiveRefreshAbort = undefined;
      authRetryPending = true;
      log('unauthorized_retry', { reason });
      let refresh: Promise<string>;
      try {
        refresh = Promise.resolve(owner.client.refreshRejectedToken(rejectedToken));
      } catch (err) {
        failRetry(reason, err);
        return;
      }
      void refresh.then(
        (replacement) => {
          if (userClosed || subscriptionFailed) {
            authRetryPending = false;
            return;
          }
          try {
            openSocket(replacement, owner.client.getTokenIssuedAt(), owner.client.getTokenExpiryTime());
          } catch (err) {
            failRetry(reason, err);
          }
        },
        (err: unknown) => {
          failRetry(reason, err);
        }
      );
    }

    function openSocket(bearerToken: string, tokenIssuedAt: number | null, tokenExpiresAt: number | null): void {
      if (userClosed || subscriptionFailed) {
        authRetryPending = false;
        return;
      }
      const socket = new WebSocket(wsUrl, protocols, {
        handshakeTimeout: 30000,
        headers: bearerToken.length > 0 ? { Authorization: `Bearer ${bearerToken}` } : undefined,
      });
      let abandoned = false;
      // Set once this socket has already failed the subscription. A later frame must not refresh and reopen: the
      // caller has settled, and close is still delivered.
      let failed = false;
      let tokenRefreshTimer: ReturnType<typeof setTimeout> | null = null;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      let paused = false;
      let inFlightMessageCallbacks = 0;
      let resolveMessageCallbacksDrained: (() => void) | undefined;
      let messageCallbacksDrained = Promise.resolve();
      const isCurrent = (): boolean => !abandoned && !userClosed && current?.socket === socket;
      const markFailed = (): void => {
        failed = true;
      };
      const beginMessageCallback = (): void => {
        if (inFlightMessageCallbacks === 0) {
          messageCallbacksDrained = new Promise<void>((resolve) => {
            resolveMessageCallbacksDrained = resolve;
          });
        }
        inFlightMessageCallbacks += 1;
      };
      const completeMessageCallback = (): void => {
        inFlightMessageCallbacks -= 1;
        if (inFlightMessageCallbacks === 0) {
          resolveMessageCallbacksDrained?.();
          resolveMessageCallbacksDrained = undefined;
        }
      };
      const clearIdleTimer = (): void => {
        if (idleTimer !== null) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };
      const restartIdleTimer = (): void => {
        if (idleTimeoutMs === 0 || paused) return;
        clearIdleTimer();
        idleTimer = setTimeout(() => {
          idleTimer = null;
          if (!isCurrent()) return;
          const error = new Error(`WebSocket idle timeout: no message received for ${idleTimeoutMs}ms`);
          log('idle_timeout', { idleTimeoutMs });
          markFailed();
          notifyError(error);
          try {
            socket.close(4008, 'WebSocket idle timeout');
          } catch (err) {
            reportAuxiliaryFailure('WebSocket idle timeout close failed', { error: toError(err).message });
          }
        }, idleTimeoutMs);
      };
      const disarm = (): void => {
        abandoned = true;
        clearIdleTimer();
        if (tokenRefreshTimer !== null) {
          clearTimeout(tokenRefreshTimer);
          tokenRefreshTimer = null;
        }
        // Remove listeners so this socket's close is not delivered as the subscription ending. Closing a socket that
        // is still connecting makes `ws` emit an error on a later tick; with no listener that would be uncaught.
        socket.removeAllListeners();
        socket.on('error', () => undefined);
        if (paused) {
          paused = false;
          socket.resume();
        }
        socket.close();
      };
      const abandon = (): void => {
        try {
          disarm();
        } catch (err) {
          reportAuxiliaryFailure('WebSocket close during authorization retry failed', {
            error: toError(err).message,
          });
        }
        if (current?.socket === socket) current = undefined;
      };

      log('connect', { headers: bearerToken.length > 0 ? { Authorization: '[REDACTED]' } : undefined, protocols });

      if (tokenIssuedAt !== null && tokenExpiresAt !== null && options?.onTokenRefreshNeeded) {
        const refreshTime = calculateTokenRefreshTime(tokenIssuedAt, tokenExpiresAt);
        const delayMs = Math.max(0, refreshTime - Date.now());

        log('token_refresh_scheduled', {
          tokenIssuedAt: new Date(tokenIssuedAt).toISOString(),
          tokenExpiresAt: new Date(tokenExpiresAt).toISOString(),
          refreshAt: new Date(refreshTime).toISOString(),
          delayMs,
        });

        tokenRefreshTimer = setTimeout(() => {
          tokenRefreshTimer = null;
          if (!isCurrent()) return;
          const abort = new AbortController();
          proactiveRefreshAbort = abort;
          void (async (): Promise<void> => {
            if (options.onTokenExpiring) {
              observeCallback(options.onTokenExpiring, (error) => {
                if (!isCurrent()) return;
                notifyError(error);
                log('token_expiring_handler_error', { error: error.message });
              });
            }

            log('token_refresh_triggered', { reason: 'proactive_refresh' });

            let closeCode = 4000;
            let closeReason = 'Token refresh required';
            try {
              const closeParams = await options.onTokenRefreshNeeded?.(abort.signal);
              if (abort.signal.aborted || !isCurrent()) return;
              closeCode = closeParams?.code ?? closeCode;
              closeReason = closeParams?.reason ?? closeReason;
            } catch (err) {
              const error = toError(err);
              if (isCurrent()) {
                markFailed();
                notifyError(error);
                log('token_refresh_handler_error', { error: error.message });
              }
            }

            if (abort.signal.aborted || !isCurrent()) return;
            try {
              socket.close(closeCode, closeReason);
            } catch (err) {
              const error = toError(err);
              markFailed();
              notifyError(error);
              log('token_refresh_close_error', { error: error.message });
            }
          })().catch((err: unknown) => {
            const error = toError(err);
            if (!isCurrent()) return;
            markFailed();
            notifyError(error);
            log('token_refresh_error', { error: error.message });
            try {
              socket.close(4000, 'Token refresh required');
            } catch {
              // The original refresh failure was already reported.
            }
          });
        }, delayMs);
      }

      socket.on('open', () => {
        if (!isCurrent() || subscriptionFailed) return;
        if (callerPaused) {
          paused = true;
          socket.pause();
        } else {
          restartIdleTimer();
        }
        try {
          socket.send(JSON.stringify(requestMessage));
          log('send', requestMessage);
        } catch (err) {
          const error = toError(err);
          log('send_error', { message: error.message });
          markFailed();
          notifyError(error);
          socket.close();
          return;
        }

        // Once per connect. A replacement socket does not run setup a second time.
        if (handlers.onOpen && !openedNotified) {
          openedNotified = true;
          observeCallback(handlers.onOpen, (error) => {
            if (userClosed || subscriptionFailed) return;
            subscriptionFailed = true;
            authRetryPending = false;
            log('open_handler_error', { error: error.message });
            notifyError(error);
            if (!isCurrent()) {
              // The socket this handler opened was replaced. Fail the replacement too.
              const live = current;
              if (live) {
                live.markFailed();
                live.socket.close(1011, 'Open handler failed');
              } else {
                notifyClose(1011, 'Open handler failed');
              }
              return;
            }
            markFailed();
            socket.close(1011, 'Open handler failed');
          });
        }
      });

      socket.on('message', (rawData: RawData) => {
        if (!isCurrent() || failed || subscriptionFailed) return;
        restartIdleTimer();
        let dataString: string;
        if (Buffer.isBuffer(rawData)) {
          dataString = rawData.toString('utf8');
        } else if (Array.isArray(rawData)) {
          dataString = Buffer.concat(rawData).toString('utf8');
        } else {
          dataString = new TextDecoder().decode(rawData);
        }
        let parsed: unknown;
        try {
          parsed = WebSocketErrorUtils.safeJsonParse(dataString, 'WebSocket message');
        } catch (err) {
          const error = toError(err);
          markFailed();
          notifyError(error);
          socket.close(1003, 'Invalid JSON received');
          log('parse_error', { raw: dataString, error: error.message });
          return;
        }

        // Before any data frame, a redacted auth-shaped error is the ledger rejecting the bearer token after the
        // handshake. Refresh and reopen once. PERMISSION_DENIED is not this shape: the token was accepted. A frame
        // that arrives after this socket has already failed the subscription is ignored above.
        if (!authRecoveryUsed && !deliveredMessage && bearerToken.length > 0 && isRecoverableRedactedFrame(parsed)) {
          authRecoveryUsed = true;
          abandon();
          retryWithFreshToken(bearerToken, 'redacted_error_frame');
          return;
        }
        if (authRecoveryUsed && bearerToken.length > 0 && redactedFrameMayRejectToken(parsed)) {
          dropRejected(bearerToken);
        }
        deliveredMessage = true;

        beginMessageCallback();

        void runCallback(
          (): void | Promise<void> => handlers.onMessage(parsed as InboundMessage, dataString),
          (error) => {
            if (!isCurrent()) return;
            markFailed();
            notifyError(error);
            socket.close(1011, 'Message handler failed');
            log('message_handler_error', { error: error.message });
          },
          () => log('message', parsed)
        )
          .catch((err: unknown) => {
            reportAuxiliaryFailure('WebSocket message callback failure handling failed', {
              error: toError(err).message,
            });
          })
          .finally(completeMessageCallback);
      });

      socket.on('error', (err: Error) => {
        if (!isCurrent()) return;
        log('socket_error', { message: err.message });
        // `ws` aborts a non-101 handshake with this exact message. Refresh and open the socket once. A second 401 is
        // reported and the replacement token is dropped. 403 is left alone: the token was accepted.
        if (!authRecoveryUsed && err.message === 'Unexpected server response: 401' && bearerToken.length > 0) {
          authRecoveryUsed = true;
          abandon();
          retryWithFreshToken(bearerToken, 'handshake_401');
          return;
        }
        if (err.message === 'Unexpected server response: 401' && bearerToken.length > 0) {
          dropRejected(bearerToken);
        }
        markFailed();
        notifyError(err);
      });

      socket.on('close', (code: number, reason: Buffer) => {
        if (!isCurrent()) return;
        clearIdleTimer();
        if (tokenRefreshTimer !== null) {
          clearTimeout(tokenRefreshTimer);
          tokenRefreshTimer = null;
        }
        const closeReason = reason.toString();
        log('close', { code, reason: closeReason });
        void messageCallbacksDrained.then(() => {
          notifyClose(code, closeReason);
        });
      });

      current = {
        socket,
        disarm,
        markFailed,
        pause: (): void => {
          if (paused || socket.readyState !== WebSocket.OPEN) return;
          paused = true;
          clearIdleTimer();
          socket.pause();
        },
        resume: (): void => {
          if (!paused) return;
          paused = false;
          socket.resume();
          if (socket.readyState === WebSocket.OPEN && !callerPaused) restartIdleTimer();
        },
      };
      authRetryPending = false;
    }

    openSocket(initialToken, this.client.getTokenIssuedAt(), this.client.getTokenExpiryTime());

    return {
      close: () => {
        userClosed = true;
        const live = current;
        current = undefined;
        live?.disarm();
      },
      isConnected: () => current?.socket.readyState === WebSocket.OPEN,
      getConnectionState: () => {
        if (current) return current.socket.readyState;
        // CLOSED would look terminal and invite a second subscription while this one is about to reopen.
        if (authRetryPending && !userClosed && !subscriptionFailed) return WebSocket.CONNECTING;
        return WebSocket.CLOSED;
      },
      pause: () => {
        callerPaused = true;
        current?.pause();
      },
      resume: () => {
        callerPaused = false;
        current?.resume();
      },
    };
  }

  private buildWsUrl(base: string, path: string): string {
    const hasProtocol = base.startsWith('http://') || base.startsWith('https://');
    const normalizedBase = hasProtocol ? base : `https://${base}`;
    const wsBase = normalizedBase.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:');
    return `${wsBase}${path}`;
  }
}
