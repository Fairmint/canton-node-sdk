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

/**
 * Manages OAuth2 authentication and token lifecycle. Delegates token acquisition and caching to
 * {@link TokenLifecycleManager} internally.
 */
export class AuthenticationManager {
  private authGeneration = 0;
  private readonly delegate: TokenLifecycleManager;
  private readonly debugContext: AuthDebugContext;
  private readonly debugEnabled: boolean;
  private pendingAuthentication: Promise<string> | null = null;
  /**
   * Shared refresh after the ledger rejected a cached bearer token. Joiners wait here; `pendingAuthentication` is the
   * token request underneath it.
   */
  private pendingUnauthorizedRefresh: Promise<string> | null = null;
  /**
   * The refresh started by {@link refreshAfterUnauthorized}, with how many callers are still waiting on it. The OAuth
   * POST is aborted only after the last waiter gives up.
   */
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
   * `timeoutMs` bounds how long a caller waits for the delegate's authentication call without canceling it, so a
   * still-pending delegate call keeps running. It stores the token only while this attempt is still the current
   * generation, so a later `clearToken` and a newer fetch cannot be overwritten.
   *
   * `signal`, when supplied, stops waiting immediately on abort instead of holding the timer for the full `timeoutMs`.
   * Abort and timeout stop this caller waiting; they do not cancel in-flight token work or retry backoff shared with
   * other waiters. An already-aborted `signal` short-circuits before the delegate is ever invoked, independent of
   * `timeoutMs`.
   */
  public async authenticate(timeoutMs: number = DEFAULT_HTTP_TIMEOUT_MS, signal?: AbortSignal): Promise<string> {
    // Check before touching the delegate or any shared in-flight state: an already-aborted caller must never
    // trigger (or join) a token request, independent of `timeoutMs`.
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
        // When generation advanced, `token` is a newer cache hit or this attempt's fetch. Do not
        // clearToken — that would wipe a warm cache other waiters already joined after clearToken.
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
   * Retries the live token POST for transient failures only, using the same attempt budget and backoff as semantic-read
   * HttpClient retries. Callers still share this promise via `pendingAuthentication`, so concurrent `authenticate()`
   * waits join one in-flight request including its retries. Backoff is not tied to any one caller's AbortSignal:
   * aborting a waiter unblocks that caller via `withAuthTimeout` without cancelling retries for remaining joiners.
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
   * Drop `rejectedToken` when it is still cached, without fetching a replacement. An in-flight token request is left
   * running so it can publish its result. A newer cached token is left alone.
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
   * The ledger rejected `rejectedToken` while it was still cached. Drop that token if it is still the cached one, then
   * return a replacement. Concurrent callers share one token request. A cache that already holds a different token is
   * returned without another fetch. An already-aborted `signal` rejects before the cache is touched.
   *
   * This does not retry a 401 from the token endpoint itself. That response means the credentials were refused.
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

    // Only the rejected token is cleared. A newer cache entry stays. An in-flight fetch is joined instead of cancelled:
    // `clearToken` would drop `pendingAuthentication` and a second request could finish last and overwrite the cache.
    // A cache that is already empty still joins that fetch, so a delayed 401 does not start a second POST.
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

    // Publish before the first await so a concurrent 401 joins this refresh. The OAuth POST is aborted only when every
    // waiter has timed out or aborted. A late response cannot replace a newer token.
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
   * Wait for a shared unauthorized refresh. Each caller keeps its own timeout. The token request is aborted only when
   * the last waiter gives up, so a short timeout does not cancel a refresh another caller is still waiting on.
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

  /** Drop one waiter of `refreshPromise`. Abort that POST only when nobody is left waiting on it. */
  private finishUnauthorizedWaiter(gaveUp: boolean, refreshPromise: Promise<string>): void {
    const active = this.unauthorizedRefresh;
    if (active?.refreshPromise !== refreshPromise) return;
    active.waiters -= 1;
    if (gaveUp && active.waiters <= 0) {
      this.abandonUnauthorizedRefresh(active.authenticationPromise, active.refreshPromise, active.controller);
    }
  }

  /**
   * The caller stopped waiting. Drop the shared refresh so the next authentication opens a new token request, and
   * ignore a response from the one that was abandoned.
   */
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
   * Bounds how long a caller waits for `promise` without canceling the underlying delegate call. `timeoutMs === 0` only
   * disables the timer, restoring the unbounded-wait budget; it does not skip abort handling, since cancellation and
   * the timeout budget are independent concerns. A `signal` that is already aborted before this call begins rejects
   * immediately instead of waiting on `promise`.
   *
   * Clears its own timer as soon as `signal` aborts so a caller-driven cancellation never leaves a live timer handle
   * behind for the remainder of `timeoutMs`. The `finally` removes the abort listener on every outcome (success,
   * timeout, or abort) so a long-lived, reused `signal` never accumulates listeners across repeated calls.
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
 * Node/axios transport codes that are safe to retry on a token POST. `ECONNABORTED` is intentionally omitted: axios
 * uses it for request timeouts, which must not be retried (same reason as {@link TimeoutError}).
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

/** Token POSTs bypass HttpClient, so the token manager's single axios.post is retried here for transient failures only. */
function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function isRetryableTokenError(error: unknown): boolean {
  if (error instanceof TimeoutError || isAbortError(error)) {
    return false;
  }

  const status = readErrorStatus(error);
  if (status !== undefined) {
    // 5xx from the token endpoint (Authentik 502/EOF) is typically a brief backend blip.
    // 4xx like 401/403/400 invalid_grant is a credential/request problem and will not recover.
    return status >= 500 && status < 600;
  }

  // Missing access_token and grant-config problems are AuthenticationError, not transport failures.
  if (error instanceof Error && error.name === 'AuthenticationError') {
    return false;
  }

  // The token manager wraps axios no-response as a status-less HttpError whose `.code` is `HTTP_ERROR`, dropping
  // the Node transport code. Only retry when a recognized connect-level signal is still visible in the
  // message, `cause`, nested `code`, or axios's usual "socket hang up" text.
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

/** Converts Canton's auth config format to the token manager's auth config format. */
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

/** Adapts Canton's Logger to the token manager's logger interface. */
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
