import { TimeoutError } from '../errors';
import { abortableSleep, createAbortError, isAbortError, throwIfAborted } from '../http/abort';
import { DEFAULT_HTTP_TIMEOUT_MS } from '../http/HttpClient';
import { DEFAULT_READ_RETRY_MAX_ATTEMPTS, defaultReadRetryBackoffMs } from '../http/request-retry';
import { type Logger } from '../logging';
import { type AuthConfig } from '../types';
import {
  TokenLifecycleManager,
  type TokenAcquireOptions,
  type TokenAuthConfig,
  type TokenLifecycleLogger,
} from './token-lifecycle';

export interface AuthResponse {
  readonly access_token: string;
  readonly token_type?: string;
  readonly expires_in?: number;
  readonly scope?: string;
}

type AuthDebugEvent =
  'token_cache_hit' | 'token_cleared' | 'token_issued' | 'token_refreshed' | 'token_request' | 'token_request_failed';

type AuthCacheState = 'missing' | 'non_expiring' | 'refresh_window' | 'valid';

interface AuthDebugContext {
  readonly authType: TokenAuthConfig['type'];
  readonly authUrl?: string;
  readonly clientId?: string;
  readonly grantType?: 'client_credentials' | 'password';
  readonly tokenUrl?: string;
}

interface TokenStateSnapshot {
  readonly expiryTime: number | null;
  readonly hasToken: boolean;
  readonly isValid: boolean;
  readonly issuedAt: number | null;
  readonly lifetimeMs: number | null;
}

let authDebugSequence = 0;

/** Acquires and caches bearer tokens through {@link TokenLifecycleManager}, sharing one request between callers. */
export class AuthenticationManager {
  private authGeneration = 0;
  private readonly delegate: TokenLifecycleManager;
  private readonly debugContext: AuthDebugContext;
  private readonly debugEnabled: boolean;
  private pendingAuthentication: Promise<string> | null = null;
  /** Shared refresh after a rejected bearer token; `pendingAuthentication` is the token request underneath it. */
  private pendingUnauthorizedRefresh: Promise<string> | null = null;
  /** The refresh above with its number of waiters. Its OAuth POST is aborted only after the last waiter gives up. */
  private unauthorizedRefresh: {
    readonly authenticationPromise: Promise<string>;
    readonly refreshPromise: Promise<string>;
    readonly controller: AbortController;
    waiters: number;
  } | null = null;

  constructor(authUrl: string, authConfig: AuthConfig, logger?: Logger) {
    const tokenAuthConfig = toTokenAuthConfig(authUrl, authConfig, logger);
    this.debugContext = createAuthDebugContext(authUrl, tokenAuthConfig);
    this.debugEnabled = isAuthDebugEnabled();
    this.delegate = new TokenLifecycleManager(tokenAuthConfig, toTokenLogger(logger));
  }

  /**
   * Returns the cached token or fetches one. `timeoutMs` and `signal` bound only this caller's wait: they do not cancel
   * a token request or retry backoff shared with other waiters. An already-aborted `signal` never starts a request. The
   * token is stored only while this attempt is the current generation, so it cannot overwrite a newer one.
   */
  public async authenticate(timeoutMs: number = DEFAULT_HTTP_TIMEOUT_MS, signal?: AbortSignal): Promise<string> {
    // Before any shared state: an already-aborted caller must neither start nor join a token request.
    throwIfAborted(signal);
    const beforeSnapshot = this.captureTokenSnapshot();
    const requestReason = this.getTokenRequestReason(beforeSnapshot);

    if (requestReason === null) {
      const token = await this.withAuthTimeout(this.delegate.authenticate(), timeoutMs, signal);
      const afterSnapshot = this.captureTokenSnapshot();
      this.logAuthDebug('token_cache_hit', afterSnapshot);
      return token;
    }

    if (this.pendingAuthentication) {
      // Joining a 401 refresh counts as a waiter, so that caller's timeout cannot abort the POST underneath.
      if (this.unauthorizedRefresh?.authenticationPromise === this.pendingAuthentication) {
        return this.waitForUnauthorizedRefresh(this.unauthorizedRefresh.refreshPromise, timeoutMs, signal);
      }
      return this.withAuthTimeout(this.pendingAuthentication, timeoutMs, signal);
    }

    this.logAuthDebug('token_request', beforeSnapshot, { requestReason });

    const requestGeneration = this.authGeneration;
    const authenticationPromise = this.authenticateDelegateWithRetry({
      commitAllowed: () => this.authGeneration === requestGeneration,
    })
      .then((token) => {
        const afterSnapshot = this.captureTokenSnapshot();
        this.logAuthDebug(beforeSnapshot.hasToken ? 'token_refreshed' : 'token_issued', afterSnapshot, {
          requestReason,
          ...(requestGeneration !== this.authGeneration ? { staleRequest: true } : {}),
        });
        // If the generation advanced, do not clearToken: that would wipe a warm cache other waiters already use.
        return token;
      })
      .catch((error) => {
        this.logAuthDebug('token_request_failed', beforeSnapshot, {
          error: formatAuthDebugError(error),
          requestReason,
          ...(requestGeneration !== this.authGeneration ? { staleRequest: true } : {}),
        });
        throw error;
      })
      .finally(() => {
        if (this.pendingAuthentication === authenticationPromise) {
          this.pendingAuthentication = null;
        }
      });

    this.pendingAuthentication = authenticationPromise;
    return this.withAuthTimeout(authenticationPromise, timeoutMs, signal);
  }

  /**
   * Retries the token POST for transient failures only, with the attempt budget and backoff of semantic-read HttpClient
   * retries. Callers share it through `pendingAuthentication`, so backoff is not tied to any one caller's signal.
   */
  private async authenticateDelegateWithRetry(options?: TokenAcquireOptions): Promise<string> {
    const maxAttempts = DEFAULT_READ_RETRY_MAX_ATTEMPTS;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (isSignalAborted(options?.signal)) {
        throw createAbortError(options?.signal);
      }
      try {
        return await this.delegate.authenticate(options);
      } catch (error) {
        if (isSignalAborted(options?.signal) || attempt >= maxAttempts || !isRetryableTokenError(error)) {
          throw error;
        }
        await abortableSleep(defaultReadRetryBackoffMs({ attempt }), options?.signal);
      }
    }

    throw new Error('Token request retry loop completed without a response or error');
  }

  public async getBearerToken(timeoutMs: number = DEFAULT_HTTP_TIMEOUT_MS, signal?: AbortSignal): Promise<string> {
    return this.authenticate(timeoutMs, signal);
  }

  /**
   * Drops `rejectedToken` when it is still cached, without fetching a replacement. An in-flight token request keeps
   * running, and a newer cached token is left alone.
   */
  public invalidateRejectedToken(rejectedToken: string): void {
    if (this.delegate.getCachedToken() !== rejectedToken) return;
    if (this.pendingAuthentication || this.pendingUnauthorizedRefresh) {
      this.delegate.clearToken();
      return;
    }
    this.clearToken();
  }

  public clearToken(): void {
    const beforeSnapshot = this.captureTokenSnapshot();
    this.authGeneration += 1;
    this.pendingAuthentication = null;
    this.pendingUnauthorizedRefresh = null;
    this.unauthorizedRefresh = null;
    this.delegate.clearToken();
    this.logAuthDebug('token_cleared', beforeSnapshot, { hadToken: beforeSnapshot.hasToken });
  }

  /**
   * Replaces `rejectedToken`, which the ledger refused while it was still cached. Concurrent callers share one token
   * request, and a different cached token is returned without another fetch. An already-aborted `signal` rejects before
   * the cache is touched. A 401 from the token endpoint itself is not retried: the credentials were refused.
   */
  public async refreshAfterUnauthorized(
    rejectedToken: string,
    timeoutMs: number = DEFAULT_HTTP_TIMEOUT_MS,
    signal?: AbortSignal
  ): Promise<string> {
    throwIfAborted(signal);

    if (this.pendingUnauthorizedRefresh) {
      return this.waitForUnauthorizedRefresh(this.pendingUnauthorizedRefresh, timeoutMs, signal);
    }

    const cachedToken = this.delegate.getCachedToken();
    if (cachedToken !== null && cachedToken !== rejectedToken) {
      return this.authenticate(timeoutMs, signal);
    }

    // Join an in-flight fetch, even with an empty cache: cancelling it with `clearToken` would let a second request
    // finish last and overwrite the cache.
    if (this.pendingAuthentication && (cachedToken === null || cachedToken === rejectedToken)) {
      if (cachedToken === rejectedToken) {
        this.delegate.clearToken();
      }
      if (this.unauthorizedRefresh?.authenticationPromise === this.pendingAuthentication) {
        return this.waitForUnauthorizedRefresh(this.unauthorizedRefresh.refreshPromise, timeoutMs, signal);
      }
      const inFlight = this.pendingAuthentication;
      const joined = inFlight.finally(() => {
        if (this.pendingUnauthorizedRefresh === joined) {
          this.pendingUnauthorizedRefresh = null;
        }
      });
      this.pendingUnauthorizedRefresh = joined;
      return this.withAuthTimeout(joined, timeoutMs, signal);
    }
    if (cachedToken === rejectedToken) {
      this.clearToken();
    }

    // Publish before the first await so a concurrent 401 joins this refresh.
    const requestGeneration = this.authGeneration;
    const controller = new AbortController();
    const authenticationPromise = this.authenticateDelegateWithRetry({
      signal: controller.signal,
      // A caller that opted out of a wait budget still must not leave the POST pending forever.
      ...(timeoutMs === 0 ? { timeoutMs: DEFAULT_HTTP_TIMEOUT_MS } : {}),
      commitAllowed: () => this.authGeneration === requestGeneration && !controller.signal.aborted,
    }).finally(() => {
      if (this.pendingAuthentication === authenticationPromise) {
        this.pendingAuthentication = null;
      }
    });
    this.pendingAuthentication = authenticationPromise;
    // A waiter that already timed out must not leave this rejection unhandled.
    void authenticationPromise.catch(() => undefined);
    const refreshPromise = authenticationPromise.finally(() => {
      if (this.pendingUnauthorizedRefresh === refreshPromise) {
        this.pendingUnauthorizedRefresh = null;
      }
      if (this.unauthorizedRefresh?.refreshPromise === refreshPromise) {
        this.unauthorizedRefresh = null;
      }
    });
    this.pendingUnauthorizedRefresh = refreshPromise;
    this.unauthorizedRefresh = {
      authenticationPromise,
      refreshPromise,
      controller,
      waiters: 0,
    };
    return this.waitForUnauthorizedRefresh(refreshPromise, timeoutMs, signal);
  }

  /**
   * Waits for a shared unauthorized refresh with this caller's own timeout. The token request is aborted only when the
   * last waiter gives up.
   */
  private async waitForUnauthorizedRefresh(
    refreshPromise: Promise<string>,
    timeoutMs: number,
    signal: AbortSignal | undefined
  ): Promise<string> {
    const tracked = this.unauthorizedRefresh?.refreshPromise === refreshPromise;
    if (tracked && this.unauthorizedRefresh) {
      this.unauthorizedRefresh.waiters += 1;
    }
    let gaveUp = false;
    try {
      return await this.withAuthTimeout(refreshPromise, timeoutMs, signal);
    } catch (error) {
      gaveUp = error instanceof TimeoutError || isAbortError(error);
      throw error;
    } finally {
      if (tracked) this.finishUnauthorizedWaiter(gaveUp, refreshPromise);
    }
  }

  private finishUnauthorizedWaiter(gaveUp: boolean, refreshPromise: Promise<string>): void {
    const active = this.unauthorizedRefresh;
    if (active?.refreshPromise !== refreshPromise) return;
    active.waiters -= 1;
    if (gaveUp && active.waiters <= 0) {
      this.abandonUnauthorizedRefresh(active.authenticationPromise, active.refreshPromise, active.controller);
    }
  }

  /** Drops the shared refresh so the next authentication opens a new request, and ignores the abandoned one's response. */
  private abandonUnauthorizedRefresh(
    authenticationPromise: Promise<string>,
    refreshPromise: Promise<string>,
    controller: AbortController
  ): void {
    this.authGeneration += 1;
    controller.abort();
    if (this.pendingAuthentication === authenticationPromise) {
      this.pendingAuthentication = null;
    }
    if (this.pendingUnauthorizedRefresh === refreshPromise) {
      this.pendingUnauthorizedRefresh = null;
    }
    if (this.unauthorizedRefresh?.refreshPromise === refreshPromise) {
      this.unauthorizedRefresh = null;
    }
  }

  public getTokenExpiryTime(): number | null {
    return this.delegate.getTokenExpiryTime();
  }

  public getTokenIssuedAt(): number | null {
    return this.delegate.getTokenIssuedAt();
  }

  public getTokenLifetimeMs(): number | null {
    return this.delegate.getTokenLifetimeMs();
  }

  /**
   * Bounds how long a caller waits for `promise` without canceling it. `timeoutMs === 0` disables only the timer; an
   * aborted `signal` still rejects at once. The timer and abort listener are removed on every outcome, so a long-lived
   * `signal` does not accumulate listeners.
   */
  private async withAuthTimeout(promise: Promise<string>, timeoutMs: number, signal?: AbortSignal): Promise<string> {
    if (timeoutMs === 0 && signal === undefined) return promise;
    throwIfAborted(signal);

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      onAbort = (): void => {
        clearTimeout(timer);
        reject(createAbortError(signal));
      };
      if (timeoutMs !== 0) {
        timer = setTimeout(() => {
          reject(new TimeoutError(`Authentication request timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      signal?.addEventListener('abort', onAbort, { once: true });
    });

    try {
      return await Promise.race([promise, timeoutPromise]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }

  private captureTokenSnapshot(): TokenStateSnapshot {
    const issuedAt = this.delegate.getTokenIssuedAt();
    const expiryTime = this.delegate.getTokenExpiryTime();
    const lifetimeMs = this.delegate.getTokenLifetimeMs();
    const hasToken = issuedAt !== null;

    return {
      expiryTime,
      hasToken,
      isValid: hasToken && isTokenValid(issuedAt, expiryTime, lifetimeMs),
      issuedAt,
      lifetimeMs,
    };
  }

  private getTokenRequestReason(snapshot: TokenStateSnapshot): 'missing_token' | 'refresh_window' | null {
    const cacheState = this.getCacheState(snapshot);
    if (cacheState === 'missing') {
      return 'missing_token';
    }
    if (cacheState === 'refresh_window') {
      return 'refresh_window';
    }
    return null;
  }

  private getCacheState(snapshot: TokenStateSnapshot): AuthCacheState {
    if (!snapshot.hasToken) {
      return 'missing';
    }
    if (snapshot.expiryTime === null) {
      return 'non_expiring';
    }
    return snapshot.isValid ? 'valid' : 'refresh_window';
  }

  private logAuthDebug(
    event: AuthDebugEvent,
    snapshot: TokenStateSnapshot,
    extras: Readonly<Record<string, boolean | number | string>> = {}
  ): void {
    if (!this.shouldLogAuthDebug()) {
      return;
    }

    const payload: Record<string, boolean | number | string | null> = {
      authType: this.debugContext.authType,
      cacheState: this.getCacheState(snapshot),
      event,
      hasToken: snapshot.hasToken,
      pid: process.pid,
      seq: nextAuthDebugSequence(),
      timestamp: new Date().toISOString(),
      tokenExpiryTime: snapshot.expiryTime,
      tokenIssuedAt: snapshot.issuedAt,
      tokenLifetimeMs: snapshot.lifetimeMs,
    };

    const tokenAgeMs = snapshot.issuedAt === null ? null : Math.max(0, Date.now() - snapshot.issuedAt);
    payload['tokenAgeMs'] = tokenAgeMs;

    if (this.debugContext.authUrl) {
      payload['authUrl'] = this.debugContext.authUrl;
    }
    if (this.debugContext.clientId) {
      payload['clientId'] = this.debugContext.clientId;
    }
    if (this.debugContext.grantType) {
      payload['grantType'] = this.debugContext.grantType;
    }
    if (this.debugContext.tokenUrl) {
      payload['tokenUrl'] = this.debugContext.tokenUrl;
    }

    for (const [key, value] of Object.entries(extras)) {
      payload[key] = value;
    }

    // eslint-disable-next-line no-console -- opt-in debug tracing for token lifecycle diagnostics
    console.info(`[FAIRMINT_AUTH_DEBUG] ${JSON.stringify(payload)}`);
  }

  private shouldLogAuthDebug(): boolean {
    return this.debugEnabled && this.debugContext.authType === 'oauth2';
  }
}

/**
 * Node/axios transport codes that are safe to retry on a token POST. `ECONNABORTED` is omitted: axios uses it for
 * request timeouts, which must not be retried (like {@link TimeoutError}).
 */
const RETRYABLE_TOKEN_TRANSPORT_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
]);

const RETRYABLE_TOKEN_TRANSPORT_SIGNAL_PATTERN =
  /\b(?:ECONNRESET|ECONNREFUSED|EPIPE|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EOF)\b|socket hang up/iu;

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function isRetryableTokenError(error: unknown): boolean {
  if (error instanceof TimeoutError || isAbortError(error)) {
    return false;
  }

  const status = readErrorStatus(error);
  if (status !== undefined) {
    // 5xx is typically a brief backend blip; 4xx is a credential or request problem that will not recover.
    return status >= 500 && status < 600;
  }

  // A missing access_token or a grant-config problem, not a transport failure.
  if (error instanceof Error && error.name === 'AuthenticationError') {
    return false;
  }

  // The token manager drops the Node transport code of a request with no response, so retry only when a connect-level
  // signal is still visible in the message, `cause` or nested `code`.
  return hasRetryableTokenTransportSignal(error);
}

function hasRetryableTokenTransportSignal(error: unknown): boolean {
  const seen = new Set<unknown>();
  const stack: unknown[] = [error];

  while (stack.length > 0) {
    const current = stack.pop();
    if (current === null || current === undefined || seen.has(current)) {
      continue;
    }
    if (typeof current === 'string') {
      if (RETRYABLE_TOKEN_TRANSPORT_SIGNAL_PATTERN.test(current)) {
        return true;
      }
      continue;
    }
    if (typeof current !== 'object') {
      continue;
    }
    seen.add(current);

    if ('code' in current && typeof current.code === 'string' && RETRYABLE_TOKEN_TRANSPORT_CODES.has(current.code)) {
      return true;
    }
    if ('message' in current && typeof current.message === 'string') {
      stack.push(current.message);
    }
    if ('cause' in current) {
      stack.push(current.cause);
    }
    if ('error' in current) {
      stack.push(current.error);
    }
    if ('context' in current) {
      stack.push(current.context);
    }
  }

  return false;
}

function readErrorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('status' in error)) {
    return undefined;
  }
  const { status } = error;
  return typeof status === 'number' && Number.isInteger(status) ? status : undefined;
}

function toTokenAuthConfig(authUrl: string, config: AuthConfig, logger?: Logger): TokenAuthConfig {
  if (config.bearerToken) {
    return { type: 'bearer', token: config.bearerToken };
  }

  if (config.tokenGenerator) {
    return { type: 'generator', generate: config.tokenGenerator };
  }

  if (!config.clientId || config.clientId.trim() === '') {
    if (authUrl && authUrl.trim() !== '') {
      logger?.warn?.(
        `[AuthenticationManager] Auth URL is configured (${authUrl}) but clientId is empty. ` +
          `Requests will be sent without authentication. ` +
          `Set CANTON_<NETWORK>_<PROVIDER>_LEDGER_JSON_API_CLIENT_ID to fix.`
      );
    }
    return { type: 'none' };
  }

  const tokenUrl = authUrl.endsWith('/') ? authUrl : `${authUrl}/`;

  if (config.grantType === 'password') {
    return {
      type: 'oauth2' as const,
      tokenUrl,
      clientId: config.clientId,
      grantType: 'password' as const,
      username: config.username,
      password: config.password,
      ...(config.audience ? { audience: config.audience } : {}),
      ...(config.scope ? { scope: config.scope } : {}),
    };
  }

  return {
    type: 'oauth2' as const,
    tokenUrl,
    clientId: config.clientId,
    grantType: 'client_credentials' as const,
    ...(config.clientSecret ? { clientSecret: config.clientSecret } : {}),
    ...(config.audience ? { audience: config.audience } : {}),
    ...(config.scope ? { scope: config.scope } : {}),
  };
}

function toTokenLogger(logger: Logger | undefined): TokenLifecycleLogger | undefined {
  if (!logger) return undefined;
  const adapted: TokenLifecycleLogger = {};
  if (logger.debug) adapted.debug = logger.debug.bind(logger);
  if (logger.info) adapted.info = logger.info.bind(logger);
  if (logger.warn) adapted.warn = logger.warn.bind(logger);
  if (logger.error) adapted.error = logger.error.bind(logger);
  return adapted;
}

function createAuthDebugContext(authUrl: string, config: TokenAuthConfig): AuthDebugContext {
  if (config.type !== 'oauth2') {
    return {
      authType: config.type,
      ...(authUrl ? { authUrl } : {}),
    };
  }

  return {
    authType: config.type,
    ...(authUrl ? { authUrl } : {}),
    ...(config.clientId ? { clientId: config.clientId } : {}),
    ...(config.grantType ? { grantType: config.grantType } : {}),
    ...(config.tokenUrl ? { tokenUrl: config.tokenUrl } : {}),
  };
}

function formatAuthDebugError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, ' ').trim();
}

function isAuthDebugEnabled(): boolean {
  const rawValue = process.env['FAIRMINT_AUTH_DEBUG'];
  if (rawValue === undefined) {
    return false;
  }
  return ['1', 'true', 'yes', 'on'].includes(rawValue.toLowerCase());
}

function isTokenValid(issuedAt: number | null, expiryTime: number | null, lifetimeMs: number | null): boolean {
  if (issuedAt === null) {
    return false;
  }
  if (expiryTime === null) {
    return true;
  }

  const defaultBufferMs = 5 * 60 * 1000;
  const bufferMs = lifetimeMs !== null ? Math.min(defaultBufferMs, Math.floor(lifetimeMs / 2)) : defaultBufferMs;
  return Date.now() < expiryTime - bufferMs;
}

function nextAuthDebugSequence(): number {
  authDebugSequence += 1;
  return authDebugSequence;
}
