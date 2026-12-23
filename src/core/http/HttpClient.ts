import axios, { type AxiosError, type AxiosInstance, type AxiosRequestConfig } from 'axios';
import {
  ApiError,
  AuthenticationError,
  CantonError,
  ConfigurationError,
  NetworkError,
  TimeoutError,
  UnknownMutationOutcomeError,
  isDefiniteCantonMutationRejection,
  isDuplicateCantonSubmission,
  type MutationHttpMethod,
} from '../errors';
import { type Logger } from '../logging';
import { type RequestConfig } from '../types';
import { abortableSleep, awaitWithAbort, createAbortError, isAbortError, throwIfAborted } from './abort';
import {
  DEFAULT_READ_RETRY_MAX_ATTEMPTS,
  defaultReadRetryBackoffMs,
  snapshotHttpRequestOptions,
  type DeepReadonly,
  type HttpReadAttemptUrlContext,
  type HttpReadRequestOptions,
  type HttpRequestAttemptContext,
  type HttpRequestOptions,
  type HttpRequestRetryContext,
  type HttpRequestRetryStrategy,
  type RequestAttemptSummary,
  type RequestErrorClassification,
  type RequestOutcomeCertainty,
  type RequestSemantics,
} from './request-retry';
import { cloneRequestValue, deepFreezeRequestValue } from './request-value';

export interface HttpClientRetryConfig {
  /** Number of retries after the initial attempt for requests explicitly classified as semantic reads. */
  readonly maxRetries: number;
  /** Fixed delay between read retries. Omit to use {@link defaultReadRetryBackoffMs}. */
  readonly delayMs?: number;
}

/** Default read-retry policy: 5 retries after the first attempt (6 total) using the shared 60s schedule. */
export const DEFAULT_HTTP_RETRY_CONFIG: HttpClientRetryConfig = {
  maxRetries: DEFAULT_READ_RETRY_MAX_ATTEMPTS - 1,
};

/**
 * Socket-inactivity timeout applied to every request unless a caller overrides it.
 *
 * Axios disables the socket timer entirely when no timeout is set, so a Canton endpoint that accepts the TCP connection
 * and then stops responding suspends the awaiting caller forever. This value is a hang detector, not a latency budget:
 * the timer resets on every received byte, and it is deliberately larger than any documented Canton blocking wait.
 *
 * The longest legitimate silence comes from the Ledger API command service, which holds a `submit-and-wait` response
 * open until the command completes or its tracking timeout fires (`CommandServiceConfig.DefaultDefaultTrackingTimeout`,
 * 5 minutes). Every other observed Canton/Splice server bound is shorter: the JSON API's own request timeout defaults
 * to 20 seconds, Splice apps run a 38-second pekko request timeout, and Canton's console request timeout is 40 seconds.
 * Ten minutes therefore leaves 2x headroom over the slowest legitimate operation.
 *
 * Use {@link RequestConfig.timeoutMs} for a different per-request floor, or an `AbortSignal` (for example
 * `AbortSignal.timeout(ms)`) when a total deadline rather than an inactivity timer is needed.
 */
export const DEFAULT_HTTP_TIMEOUT_MS = 600_000;

/**
 * Invalidate `rejectedToken` and resolve once the bearer provider will return a replacement.
 *
 * Called after HTTP 401 on a request that sent that token. Concurrent callers may invoke it together; share one token
 * request. The client then retries the rejected call once.
 */
/**
 * Refresh after the ledger rejected `rejectedToken`. Return the replacement bearer token when it may not be cached.
 * Returning void tells the client to read the next token from the bearer provider.
 */
export type UnauthorizedRecovery = (rejectedToken: string, signal?: AbortSignal) => Promise<string | void>;

/** Drop `rejectedToken` if it is still the cached bearer token. Does not fetch a replacement. */
export type RejectedBearerToken = (rejectedToken: string) => void;

/** Construction-time transport options for {@link HttpClient}. */
export interface HttpClientOptions {
  /**
   * Socket-inactivity timeout in milliseconds applied to every request from this client. Defaults to
   * {@link DEFAULT_HTTP_TIMEOUT_MS}. `0` disables the timer and restores the unbounded-wait behavior; never use it for
   * production workloads.
   */
  readonly timeoutMs?: number;
  /** Run when a request that sent a bearer token receives HTTP 401. Without it, 401 is returned to the caller unchanged. */
  readonly onUnauthorized?: UnauthorizedRecovery;
  /**
   * Run when a bearer 401 will not be replayed, including a second 401. Drop that token if it is still cached so the
   * next call does not send it. Must not start a token request.
   */
  readonly onBearerTokenRejected?: RejectedBearerToken;
}

type HttpMethod = 'GET' | MutationHttpMethod;

interface AttemptFailure<Body> {
  readonly error: Error;
  readonly retryContext: HttpRequestRetryContext<Body>;
  readonly summary: RequestAttemptSummary;
}

/** Headers for one dispatch, plus the bearer token actually attached, when there was one. */
interface BuiltRequestHeaders {
  readonly headers: Record<string, string>;
  readonly bearerToken?: string;
}

/** Result of one attempt, including a single bearer-token refresh when the ledger returns HTTP 401. */
type DispatchRecoveryOutcome<T> =
  | {
      readonly kind: 'response';
      readonly response: T;
      readonly unauthorizedRecoveryUsed: boolean;
    }
  | {
      readonly kind: 'failure';
      readonly rawError: unknown;
      readonly dispatched: boolean;
      readonly unauthorizedRecoveryUsed: boolean;
      /** Present when refreshing the rejected token failed. Surfaced unchanged, not as an HTTP error. */
      readonly refreshFailure?: Error;
    };

/** Wraps a token-refresh failure so the request catch can rethrow it without rewriting it. */
class TokenRefreshFailure extends Error {
  public constructor(public readonly failure: Error) {
    super(failure.message);
    this.name = 'TokenRefreshFailure';
  }
}

/** Handles HTTP requests with authentication, logging, cancellation, and explicit retry safety. */
export class HttpClient {
  private readonly axiosInstance: AxiosInstance;
  private readonly bearerTokenProvider: ((signal?: AbortSignal) => Promise<string>) | undefined;
  private readonly onUnauthorized: UnauthorizedRecovery | undefined;
  private readonly onBearerTokenRejected: RejectedBearerToken | undefined;
  private readonly logger: Logger | undefined;
  private readonly defaultTimeoutMs: number;
  private retryConfig: HttpClientRetryConfig = { ...DEFAULT_HTTP_RETRY_CONFIG };

  // Error message formatting constants
  private static readonly CAUSE_TRUNCATE_LENGTH = 200;
  private static readonly CONTEXT_VALUE_TRUNCATE_LENGTH = 50;
  private static readonly RESPONSE_BODY_TRUNCATE_LENGTH = 200;
  private static readonly MAX_CONTEXT_KEYS = 3;
  private static readonly MAX_ATTEMPT_IDENTIFIER_LENGTH = 200;
  // Node's setTimeout silently clamps larger delays to 1ms, which would fire our timers almost immediately.
  private static readonly MAX_TIMEOUT_MS = 2_147_483_647;

  constructor(
    logger?: Logger,
    bearerTokenProvider?: (signal?: AbortSignal) => Promise<string>,
    options: HttpClientOptions = {}
  ) {
    this.defaultTimeoutMs = HttpClient.validateTimeoutMs(options.timeoutMs, 'HTTP client') ?? DEFAULT_HTTP_TIMEOUT_MS;
    // Every dispatched request always passes an explicit resolved `timeout` (see `makeRequest`/`dispatchRequest`), so
    // an instance-level default here would never be read; the per-request value is the single source of truth.
    this.axiosInstance = axios.create();
    this.bearerTokenProvider = bearerTokenProvider;
    this.onUnauthorized = options.onUnauthorized;
    this.onBearerTokenRejected = options.onBearerTokenRejected;
    this.logger = logger;
  }

  /** Configure the default retry policy used only by requests classified as semantic reads. */
  public setRetryConfig(config: HttpClientRetryConfig): void {
    if (!Number.isInteger(config.maxRetries) || config.maxRetries < 0) {
      throw new ConfigurationError('HTTP maxRetries must be a non-negative integer');
    }
    if (config.delayMs !== undefined && (!Number.isFinite(config.delayMs) || config.delayMs < 0)) {
      throw new ConfigurationError('HTTP retry delayMs must be a non-negative finite number');
    }
    this.retryConfig = { ...config };
  }

  public async makeGetRequest<T>(
    url: string,
    config: RequestConfig = {},
    options: HttpReadRequestOptions<undefined> = {}
  ): Promise<T> {
    return this.makeRequest<T, undefined>('GET', url, undefined, config, options);
  }

  public async makePostRequest<T, Body = unknown>(
    url: string,
    data: Body,
    config: RequestConfig = {},
    options: HttpRequestOptions<Body> = {}
  ): Promise<T> {
    return this.makeRequest<T, Body>('POST', url, data, config, options);
  }

  public async makeDeleteRequest<T>(
    url: string,
    config: RequestConfig = {},
    options: HttpRequestOptions<undefined> = {}
  ): Promise<T> {
    return this.makeRequest<T, undefined>('DELETE', url, undefined, config, options);
  }

  public async makePatchRequest<T, Body = unknown>(
    url: string,
    data: Body,
    config: RequestConfig = {},
    options: HttpRequestOptions<Body> = {}
  ): Promise<T> {
    return this.makeRequest<T, Body>('PATCH', url, data, config, options);
  }

  private async makeRequest<T, Body>(
    method: HttpMethod,
    url: string,
    initialBody: Body,
    config: RequestConfig,
    options: HttpReadRequestOptions<Body> | HttpRequestOptions<Body>
  ): Promise<T> {
    // Snapshot every caller-owned option before the first asynchronous boundary. In particular, never let replacing an
    // options signal or retry object while a token/hook is pending change the in-flight request contract.
    const requestOptions = snapshotHttpRequestOptions(options);
    const requestConfig: RequestConfig = Object.freeze({ ...config });
    const timeoutMs = HttpClient.validateTimeoutMs(requestConfig.timeoutMs, 'HTTP request') ?? this.defaultTimeoutMs;
    const {
      signal,
      retry: requestedRetry,
      requestSemantics: requestedSemantics,
      resolveReadAttemptUrl,
    } = requestOptions;
    const requestSemantics = requestedSemantics ?? (method === 'GET' ? 'read' : 'mutation');
    if (method === 'GET' && requestSemantics !== 'read') {
      throw new ConfigurationError('HTTP GET requests must use read semantics');
    }
    if (resolveReadAttemptUrl !== undefined && requestSemantics !== 'read') {
      throw new ConfigurationError('Endpoint failover is only supported for semantic reads');
    }
    const strategy = this.resolveRetryStrategy(requestSemantics, requestedRetry);
    const maxAttempts = strategy.kind === 'none' ? 1 : strategy.maxAttempts;
    this.validateMaxAttempts(maxAttempts);

    const requiresImmutableBody = strategy.kind !== 'none';
    let currentBody = this.cloneBody(initialBody);
    let lastFailure: AttemptFailure<Body> | undefined;
    // One ledger-401 recovery per logical request, including mutations and reads whose retry budget is exhausted.
    let unauthorizedRecoveryUsed = false;
    const failedAttempts: RequestAttemptSummary[] = [];

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let attemptContext: HttpRequestAttemptContext<Body>;
      let attemptUrl = url;
      let identifier: string | undefined;
      try {
        throwIfAborted(signal);

        if (attempt > 1 && strategy.kind === 'derived-body') {
          const priorFailure = lastFailure;
          if (!priorFailure) {
            throw new ConfigurationError('Cannot derive a retry body without a failed request attempt');
          }
          const derivedBody = await awaitWithAbort(async (): Promise<DeepReadonly<Body>> => {
            const body = await strategy.deriveBody(priorFailure.retryContext);
            return body;
          }, signal);
          currentBody = this.cloneDerivedBody(derivedBody);
        }

        attemptContext = this.createAttemptContext(attempt, currentBody, failedAttempts, signal, requiresImmutableBody);
        if (resolveReadAttemptUrl !== undefined) {
          const urlContext: HttpReadAttemptUrlContext<Body> = Object.freeze({
            ...attemptContext,
            originalUrl: url,
          });
          const resolvedAttemptUrl: unknown = await awaitWithAbort(
            async (): Promise<string> => resolveReadAttemptUrl(urlContext),
            signal
          );
          if (typeof resolvedAttemptUrl !== 'string' || resolvedAttemptUrl.length === 0) {
            throw new ConfigurationError('Read endpoint resolver must return a non-empty URL');
          }
          attemptUrl = resolvedAttemptUrl;
        }
        const getAttemptIdentifier = strategy.kind === 'none' ? undefined : strategy.getAttemptIdentifier;
        identifier = getAttemptIdentifier
          ? this.redactAttemptIdentifier(
              await awaitWithAbort(async (): Promise<string | undefined> => {
                const attemptIdentifier = await getAttemptIdentifier(attemptContext);
                return attemptIdentifier;
              }, signal)
            )
          : undefined;

        const beforeAttempt = strategy.kind === 'none' ? undefined : strategy.beforeAttempt;
        if (beforeAttempt) {
          await awaitWithAbort(async (): Promise<void> => {
            await beforeAttempt(attemptContext);
          }, signal);
        }
        throwIfAborted(signal);
      } catch (preDispatchError) {
        throw this.preservePriorAmbiguity(
          requestSemantics,
          method,
          attemptUrl,
          this.normalizeCallbackError(preDispatchError),
          failedAttempts
        );
      }

      let dispatched = false;
      try {
        // 401 recovery stays inside this attempt, so a semantic retry's `continue` below still belongs to the attempt loop.
        const outcome: DispatchRecoveryOutcome<T> = await this.dispatchRecoveringUnauthorized<T, Body>(
          method,
          attemptUrl,
          currentBody,
          requestConfig,
          signal,
          timeoutMs,
          requestSemantics,
          failedAttempts,
          unauthorizedRecoveryUsed
        );
        if (outcome.kind === 'response') {
          return outcome.response;
        }
        ({ unauthorizedRecoveryUsed, dispatched } = outcome);
        if (outcome.refreshFailure !== undefined) {
          throw new TokenRefreshFailure(outcome.refreshFailure);
        }
        if (outcome.rawError instanceof Error) {
          throw outcome.rawError;
        }
        throw this.normalizeCallbackError(outcome.rawError);
      } catch (rawError) {
        if (rawError instanceof TokenRefreshFailure) {
          throw rawError.failure;
        }
        if (this.isCanceledError(rawError) || isAbortError(rawError)) {
          const abortError = createAbortError(signal, rawError);
          if (requestSemantics === 'read' || (!dispatched && !this.hasAmbiguousAttempt(failedAttempts))) {
            throw abortError;
          }
          if (!dispatched) {
            throw this.toTerminalError(requestSemantics, method, attemptUrl, abortError, failedAttempts);
          }
          const canceledAttempt: RequestAttemptSummary = Object.freeze({
            attempt,
            ...(identifier !== undefined ? { identifier } : {}),
            errorClassification: 'ambiguous-mutation-outcome',
            outcomeCertainty: 'ambiguous',
            retryable: false,
          });
          throw this.toTerminalError(requestSemantics, method, attemptUrl, abortError, [
            ...failedAttempts,
            canceledAttempt,
          ]);
        }

        const error = this.handleRequestError(rawError);
        const retryable = this.isRetryableError(rawError);
        const { errorClassification, outcomeCertainty } = this.classifyRequestError(
          requestSemantics,
          error,
          dispatched,
          retryable
        );
        const summary: RequestAttemptSummary = Object.freeze({
          attempt,
          ...(identifier !== undefined ? { identifier } : {}),
          errorClassification,
          outcomeCertainty,
          retryable,
        });
        const retryContext: HttpRequestRetryContext<Body> = Object.freeze({
          ...attemptContext,
          error,
          errorClassification,
          outcomeCertainty,
          retryable,
        });
        const failure: AttemptFailure<Body> = {
          error,
          retryContext,
          summary,
        };
        lastFailure = failure;

        this.logFailedRequest(method, attemptUrl, currentBody, rawError);

        let retryRequest: boolean;
        try {
          retryRequest = await this.shouldRetry(strategy, failure, attempt, maxAttempts, requestSemantics, signal);
        } catch (retryHookError) {
          throw this.toTerminalError(
            requestSemantics,
            method,
            attemptUrl,
            this.normalizeCallbackError(retryHookError),
            [...failedAttempts, summary]
          );
        }

        if (retryRequest) {
          failedAttempts.push(summary);
          this.logRetry(method, attemptUrl, attempt, maxAttempts, summary, rawError);
          try {
            await this.waitForRetry(strategy, retryContext, signal);
          } catch (backoffError) {
            const normalizedBackoffError = this.normalizeCallbackError(backoffError);
            throw this.toTerminalError(requestSemantics, method, attemptUrl, normalizedBackoffError, failedAttempts);
          }
          continue;
        }

        // The answer to a duplicate submission was not lost, and it names the earlier copy: throw it as it is, unless an
        // attempt of this request may be that copy.
        if (isDuplicateCantonSubmission(error) && !this.hasAmbiguousAttempt(failedAttempts)) throw error;

        throw this.toTerminalError(requestSemantics, method, attemptUrl, error, [...failedAttempts, summary]);
      }
    }

    // The loop either returns or throws for every attempt.
    throw new ConfigurationError('HTTP retry loop completed without a response or error');
  }

  private resolveRetryStrategy<Body>(
    requestSemantics: RequestSemantics,
    retry: HttpRequestRetryStrategy<Body> | undefined
  ): HttpRequestRetryStrategy<Body> {
    if (retry) {
      if (retry.kind === 'none') return Object.freeze({ kind: 'none' });
      if (retry.kind === 'exact-body') return Object.freeze({ ...retry });
      if (typeof retry.deriveBody !== 'function') {
        throw new ConfigurationError('HTTP derived-body retry requires a deriveBody function');
      }
      return Object.freeze({ ...retry });
    }

    // Semantic reads retain transient retry behavior regardless of HTTP verb. Mutations must explicitly opt in because
    // their server outcome may be unknown after a response is lost.
    if (requestSemantics === 'read') {
      return Object.freeze({
        kind: 'exact-body',
        maxAttempts: this.retryConfig.maxRetries + 1,
        backoffMs: this.retryConfig.delayMs ?? defaultReadRetryBackoffMs,
      });
    }
    return Object.freeze({ kind: 'none' });
  }

  private validateMaxAttempts(maxAttempts: number): void {
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new ConfigurationError('HTTP retry maxAttempts must be a positive integer');
    }
  }

  private async shouldRetry<Body>(
    strategy: HttpRequestRetryStrategy<Body>,
    failure: AttemptFailure<Body>,
    attempt: number,
    maxAttempts: number,
    requestSemantics: RequestSemantics,
    signal: AbortSignal | undefined
  ): Promise<boolean> {
    if (strategy.kind === 'none' || attempt >= maxAttempts) return false;
    const { shouldRetry } = strategy;
    if (shouldRetry) {
      return awaitWithAbort(async (): Promise<boolean> => {
        const retry = await shouldRetry(failure.retryContext);
        return retry;
      }, signal);
    }
    if (requestSemantics === 'read') return failure.summary.retryable;
    return failure.summary.outcomeCertainty !== 'ambiguous' && failure.summary.retryable;
  }

  private async waitForRetry<Body>(
    strategy: HttpRequestRetryStrategy<Body>,
    context: HttpRequestRetryContext<Body>,
    signal: AbortSignal | undefined
  ): Promise<void> {
    if (strategy.kind === 'none') return;
    // `context.attempt` is the failed attempt (1 after the first failure), not the next attempt.
    const configuredBackoff = strategy.backoffMs ?? this.retryConfig.delayMs ?? defaultReadRetryBackoffMs;
    const delayMs =
      typeof configuredBackoff === 'function'
        ? await awaitWithAbort(async (): Promise<number> => {
            const backoff = await configuredBackoff(context);
            return backoff;
          }, signal)
        : configuredBackoff;
    if (!Number.isFinite(delayMs) || delayMs < 0) {
      throw new ConfigurationError('HTTP retry backoffMs must resolve to a non-negative finite number');
    }
    if (delayMs === 0) {
      throwIfAborted(signal);
      return;
    }
    await abortableSleep(delayMs, signal);
  }

  private createAttemptContext<Body>(
    attempt: number,
    body: Body,
    previousAttempts: readonly RequestAttemptSummary[],
    signal: AbortSignal | undefined,
    immutableBody: boolean
  ): HttpRequestAttemptContext<Body> {
    const context = {
      attempt,
      body: immutableBody ? this.createReadonlyBody(body) : (body as DeepReadonly<Body>),
      previousAttempts: Object.freeze([...previousAttempts]),
      ...(signal !== undefined ? { signal } : {}),
    };
    return Object.freeze(context);
  }

  private createReadonlyBody<Body>(body: Body): DeepReadonly<Body> {
    const cloned = this.cloneBody(body);
    return deepFreezeRequestValue(cloned) as DeepReadonly<Body>;
  }

  private cloneBody<Body>(body: Body): Body {
    try {
      return cloneRequestValue(body);
    } catch (error) {
      throw new ConfigurationError('HTTP request bodies must be structured-cloneable', {
        cause: error instanceof Error ? error.message : 'unknown clone failure',
      });
    }
  }

  /** Convert a deeply readonly callback result back into an isolated mutable transport snapshot. */
  private cloneDerivedBody<Body>(body: DeepReadonly<Body>): Body {
    try {
      return cloneRequestValue(body) as Body;
    } catch (error) {
      throw new ConfigurationError('Derived HTTP request bodies must be structured-cloneable', {
        cause: error instanceof Error ? error.message : 'unknown clone failure',
      });
    }
  }

  private async dispatchRequest<T, Body>(
    method: HttpMethod,
    url: string,
    body: Body,
    headers: Record<string, string>,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    responseType: 'json' | 'text'
  ): Promise<T> {
    const axiosConfig: AxiosRequestConfig = {
      headers,
      timeout: timeoutMs,
      ...(signal !== undefined ? { signal } : {}),
      // Axios leaves a 'text' body unparsed: the caller receives the bytes the server sent, decoded as UTF-8.
      ...(responseType === 'text' ? { responseType: 'text' } : {}),
    };

    try {
      switch (method) {
        case 'GET':
          return (await this.axiosInstance.get<T>(url, axiosConfig)).data;
        case 'POST':
          return (await this.axiosInstance.post<T>(url, body, axiosConfig)).data;
        case 'DELETE':
          return (await this.axiosInstance.delete<T>(url, axiosConfig)).data;
        case 'PATCH':
          return (await this.axiosInstance.patch<T>(url, body, axiosConfig)).data;
      }
    } catch (error) {
      if (responseType === 'text') HttpClient.parseTextErrorBody(error);
      throw error;
    }
  }

  /**
   * A 'text' request leaves the error body unparsed too. Parse a JSON object body, as axios does for 'json' requests,
   * so `handleRequestError` reads the Canton error code and message from it.
   */
  private static parseTextErrorBody(error: unknown): void {
    if (!axios.isAxiosError<unknown>(error) || error.response === undefined) return;
    const { response } = error;
    const { data } = response;
    if (typeof data !== 'string') return;
    try {
      const parsed: unknown = JSON.parse(data);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) response.data = parsed;
    } catch {
      // Not JSON: keep the text, which handleRequestError reports as the response body.
    }
  }

  /**
   * Dispatch once. On HTTP 401 for a bearer request, refresh the token and dispatch one more time. A second 401 is
   * returned as a failure so the caller surfaces the usual ApiError. At most two dispatches.
   */
  private async dispatchRecoveringUnauthorized<T, Body>(
    method: HttpMethod,
    attemptUrl: string,
    currentBody: Body,
    requestConfig: RequestConfig,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    requestSemantics: RequestSemantics,
    failedAttempts: readonly RequestAttemptSummary[],
    unauthorizedRecoveryUsed: boolean
  ): Promise<DispatchRecoveryOutcome<T>> {
    let recoveryUsed = unauthorizedRecoveryUsed;
    let replacementToken: string | undefined;

    for (let authAttempt = 1; authAttempt <= 2; authAttempt += 1) {
      let dispatched = false;
      let sentBearerToken: string | undefined;
      const bearerTokenOverride = replacementToken;
      replacementToken = undefined;
      try {
        const builtHeaders = await awaitWithAbort(async (): Promise<BuiltRequestHeaders> => {
          const headers = await this.buildHeaders(requestConfig, timeoutMs, signal, bearerTokenOverride);
          return headers;
        }, signal);
        sentBearerToken = builtHeaders.bearerToken;
        throwIfAborted(signal);
        const requestBody = this.cloneBody(currentBody);
        dispatched = true;
        const response = await this.dispatchRequest<T, Body>(
          method,
          attemptUrl,
          requestBody,
          builtHeaders.headers,
          signal,
          timeoutMs,
          requestConfig.responseType ?? 'json'
        );
        this.observeLog(
          attemptUrl,
          method === 'GET' || method === 'DELETE'
            ? { method, headers: builtHeaders.headers }
            : { method, headers: builtHeaders.headers, data: requestBody },
          response
        );
        return { kind: 'response', response, unauthorizedRecoveryUsed: recoveryUsed };
      } catch (dispatchError: unknown) {
        // 401 on the original request means it was not applied, so replaying the same body is safe for mutations.
        // A mutation is not replayed when the 401 followed a redirect: the original request may already have been
        // applied. A semantic read, including a POST read, is still refreshed when the follow-up carried the bearer
        // token. A redirect that strips Authorization did not reject this token. authAttempt === 2 must not refresh.
        const redirected = this.followedRedirect(dispatchError, attemptUrl);
        const tokenRejected = !redirected || this.finalRequestCarriedAuthorization(dispatchError);
        const redirectedMutation = requestSemantics === 'mutation' && redirected;
        if (
          authAttempt === 1 &&
          !redirectedMutation &&
          tokenRejected &&
          this.canRecoverFromUnauthorized(dispatchError, sentBearerToken, recoveryUsed)
        ) {
          recoveryUsed = true;
          this.logFailedRequest(method, attemptUrl, currentBody, dispatchError);
          this.logUnauthorizedRecovery(method, attemptUrl);
          try {
            const recovered = await this.recoverFromUnauthorized(sentBearerToken, timeoutMs, signal);
            if (recovered !== undefined) {
              replacementToken = recovered;
            }
          } catch (refreshError: unknown) {
            if (this.isCanceledError(refreshError) || isAbortError(refreshError)) {
              return {
                kind: 'failure',
                rawError: refreshError,
                dispatched: false,
                unauthorizedRecoveryUsed: recoveryUsed,
              };
            }
            return {
              kind: 'failure',
              rawError: refreshError,
              dispatched: false,
              unauthorizedRecoveryUsed: recoveryUsed,
              refreshFailure: this.preservePriorAmbiguity(
                requestSemantics,
                method,
                attemptUrl,
                this.normalizeCallbackError(refreshError),
                failedAttempts
              ),
            };
          }
          continue;
        }
        return {
          kind: 'failure',
          rawError: this.finishRejectedBearerToken(
            requestSemantics,
            method,
            attemptUrl,
            dispatchError,
            sentBearerToken
          ),
          dispatched,
          unauthorizedRecoveryUsed: recoveryUsed,
        };
      }
    }

    return {
      kind: 'failure',
      rawError: new ConfigurationError('HTTP authorization retry completed without a response or error'),
      dispatched: false,
      unauthorizedRecoveryUsed: recoveryUsed,
    };
  }

  private async buildHeaders(
    config: RequestConfig,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    bearerTokenOverride?: string
  ): Promise<BuiltRequestHeaders> {
    const headers: Record<string, string> = {};

    if (config.contentType) {
      headers['Content-Type'] = config.contentType;
    } else {
      headers['Content-Type'] = 'application/json';
    }

    if (config.includeBearerToken) {
      if (!this.bearerTokenProvider) {
        throw new AuthenticationError('Bearer token requested but no token provider is configured');
      }

      const token =
        bearerTokenOverride !== undefined && bearerTokenOverride.length > 0
          ? bearerTokenOverride
          : await this.fetchBearerToken(this.bearerTokenProvider, timeoutMs, signal);
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
        return { headers, bearerToken: token };
      }
    }

    return { headers };
  }

  /**
   * True when this 401 carried a bearer token and this logical request has not already refreshed once. 403 is not
   * recovered: the token was accepted and the call is forbidden.
   */
  private canRecoverFromUnauthorized(
    error: unknown,
    bearerToken: string | undefined,
    unauthorizedRecoveryUsed: boolean
  ): bearerToken is string {
    return (
      !unauthorizedRecoveryUsed &&
      this.onUnauthorized !== undefined &&
      typeof bearerToken === 'string' &&
      bearerToken.length > 0 &&
      axios.isAxiosError(error) &&
      error.response?.status === 401
    );
  }

  /**
   * Invalidate the rejected token. A returned replacement is sent on the replay, including when it equals the rejected
   * string. Void means the next header build reads the bearer provider, which is correct when the replacement was
   * cached.
   */
  private async recoverFromUnauthorized(
    rejectedToken: string,
    timeoutMs: number,
    signal: AbortSignal | undefined
  ): Promise<string | undefined> {
    const recover = this.onUnauthorized;
    if (!recover) return undefined;
    let explicitToken: string | undefined;
    // Same deadline as the bearer fetch for this request, including a per-request `timeoutMs`.
    await this.fetchBearerToken(
      async (providerSignal): Promise<string> => {
        const replacement = await recover(rejectedToken, providerSignal);
        if (typeof replacement === 'string' && replacement.length > 0) {
          explicitToken = replacement;
          return replacement;
        }
        return rejectedToken;
      },
      timeoutMs,
      signal
    );
    return explicitToken;
  }

  /**
   * A 401 that will not be replayed. Drop that bearer token when it is still cached. A mutation 401 that followed a
   * redirect is reported as an ambiguous outcome instead: the original request may already have been applied.
   */
  private finishRejectedBearerToken(
    requestSemantics: RequestSemantics,
    method: HttpMethod,
    url: string,
    error: unknown,
    bearerToken: string | undefined
  ): unknown {
    if (!axios.isAxiosError(error) || error.response?.status !== 401 || bearerToken === undefined) return error;
    const redirected = this.followedRedirect(error, url);
    const tokenRejected = !redirected || this.finalRequestCarriedAuthorization(error);
    if (requestSemantics === 'mutation' && redirected) {
      // The follow-up received this bearer token and rejected it. Drop it, but do not fetch or replay.
      if (tokenRejected) this.rejectBearerToken(bearerToken);
      return new NetworkError(
        `HTTP 401 arrived after a redirect, so the original ${method} may already have been applied`
      );
    }
    if (!tokenRejected) return error;
    this.rejectBearerToken(bearerToken);
    return error;
  }

  /** Cache eviction must not replace the HTTP outcome, including when the callback throws. */
  private rejectBearerToken(bearerToken: string): void {
    try {
      this.onBearerTokenRejected?.(bearerToken);
    } catch {
      // The request outcome is already decided.
    }
  }

  /** True when axios followed at least one redirect before this response. */
  private followedRedirect(error: unknown, originalUrl: string): boolean {
    if (!axios.isAxiosError(error)) return false;
    const request = error.request as
      { res?: { responseUrl?: string }; _redirectable?: { _redirectCount?: number } } | undefined;
    const redirectCount = request?._redirectable?._redirectCount;
    // A numeric count is authoritative. URL text can differ, for example `:443` removed, when nothing redirected.
    if (typeof redirectCount === 'number') return redirectCount > 0;
    const responseUrl = request?.res?.responseUrl;
    return typeof responseUrl === 'string' && responseUrl !== originalUrl;
  }

  /**
   * Whether the request that produced this response still carried an Authorization header. Cross-origin redirects strip
   * it, so that 401 did not reject the bearer token we sent on the original request.
   */
  private finalRequestCarriedAuthorization(error: unknown): boolean {
    if (!axios.isAxiosError(error)) return true;
    const request = error.request as { getHeader?: (name: string) => unknown } | undefined;
    const header = request?.getHeader?.('authorization');
    return typeof header === 'string' && header.length > 0;
  }

  /**
   * Bound the token fetch too: a silent auth endpoint would otherwise suspend the request before it is dispatched.
   * Rejects immediately, before ever invoking `provider`, when `signal` is already aborted. Clears its own timer as
   * soon as `signal` aborts so a caller-driven cancellation never leaves a live timer handle behind for the remainder
   * of `timeoutMs`, mirroring {@link abortableSleep}. `timeoutMs === 0` only skips the timer — a `signal` is still wired
   * up and honored, since cancellation and the timeout budget are independent concerns. The `finally` removes the abort
   * listener on every outcome (success, timeout, or abort) so a long-lived, reused `signal` never accumulates listeners
   * across repeated calls.
   */
  private async fetchBearerToken(
    provider: (signal?: AbortSignal) => Promise<string>,
    timeoutMs: number,
    signal: AbortSignal | undefined
  ): Promise<string> {
    throwIfAborted(signal);
    if (timeoutMs === 0 && signal === undefined) return provider(signal);

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    // The abort listener must be attached before `provider` is invoked: a provider that synchronously aborts
    // `signal` before returning its (still-pending) promise must not be missed.
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      onAbort = (): void => {
        clearTimeout(timer);
        reject(createAbortError(signal));
      };
      if (timeoutMs !== 0) {
        timer = setTimeout(() => {
          reject(new TimeoutError(`Bearer token request timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    const tokenPromise = provider(signal);

    try {
      return await Promise.race([tokenPromise, timeoutPromise]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }

  /** Invoke logging as a detached observer. Logger behavior can never affect request control flow. */
  private observeLog(url: string, request: unknown, response: unknown): void {
    if (!this.logger) return;
    try {
      const requestSnapshot = this.createLogSnapshot(request, true);
      const responseSnapshot = this.createLogSnapshot(response);
      void Promise.resolve(this.logger.logRequestResponse(url, requestSnapshot, responseSnapshot)).catch(
        () => undefined
      );
    } catch {
      // Logging is deliberately observational, including for synchronous logger failures.
    }
  }

  /** Isolate logger-owned values so a custom logger cannot mutate request or response control-flow state. */
  private createLogSnapshot(value: unknown, redactRequestHeaders = false): unknown {
    try {
      const snapshot: unknown = cloneRequestValue(this.summarizeBinaryLogValues(value));
      if (redactRequestHeaders) this.redactSensitiveLogHeaders(snapshot);
      return deepFreezeRequestValue(snapshot);
    } catch {
      return '[log value unavailable]';
    }
  }

  /** Keep binary request and response contents out of logs while retaining useful size and representation metadata. */
  private summarizeBinaryLogValues(value: unknown, ancestors = new WeakSet<object>()): unknown {
    if (value === null || typeof value !== 'object') return value;
    if (Buffer.isBuffer(value)) return { type: 'Buffer', byteLength: value.byteLength };
    if (value instanceof ArrayBuffer) return { type: 'ArrayBuffer', byteLength: value.byteLength };
    if (ArrayBuffer.isView(value)) {
      return {
        type: Object.prototype.toString.call(value).slice(8, -1),
        byteLength: value.byteLength,
      };
    }
    if (value instanceof Date) return value;

    if (ancestors.has(value)) {
      throw new TypeError('Cyclic log values are not supported');
    }
    ancestors.add(value);

    try {
      if (Array.isArray(value)) {
        return value.map((item) => this.summarizeBinaryLogValues(item, ancestors));
      }

      const prototype: unknown = Object.getPrototypeOf(value);
      if (prototype === Object.prototype || prototype === null) {
        const summarized: Record<string, unknown> = {};
        for (const [key, nested] of Object.entries(value)) {
          summarized[key] = this.summarizeBinaryLogValues(nested, ancestors);
        }
        return summarized;
      }

      return value;
    } finally {
      ancestors.delete(value);
    }
  }

  /** Remove credentials from logger-owned header snapshots without changing dispatch headers. */
  private redactSensitiveLogHeaders(request: unknown): void {
    if (typeof request !== 'object' || request === null || !('headers' in request)) return;
    const { headers } = request;
    if (typeof headers !== 'object' || headers === null) return;

    for (const headerName of Object.keys(headers)) {
      const normalizedHeaderName = headerName.toLowerCase();
      if (normalizedHeaderName === 'authorization' || normalizedHeaderName === 'proxy-authorization') {
        Reflect.set(headers, headerName, '[REDACTED]');
      }
    }
  }

  private logFailedRequest<Body>(method: HttpMethod, url: string, body: Body, error: unknown): void {
    if (!axios.isAxiosError(error)) return;
    const request = method === 'GET' || method === 'DELETE' ? { method } : { method, data: body };
    this.observeLog(url, request, error.response?.data ?? error.message);
  }

  private logRetry(
    method: HttpMethod,
    url: string,
    attempt: number,
    maxAttempts: number,
    summary: RequestAttemptSummary,
    error: unknown
  ): void {
    this.observeLog(
      url,
      {
        method,
        nextAttempt: attempt + 1,
        ...(summary.identifier !== undefined ? { attemptIdentifier: summary.identifier } : {}),
      },
      `Retrying after ${summary.errorClassification} (next attempt ${attempt + 1}/${maxAttempts}): ${
        axios.isAxiosError(error) ? (error.response?.status ?? 'network error') : 'request error'
      }`
    );
  }

  /** The server rejected the bearer token. The retry is immediate and does not consume the semantic-retry budget. */
  private logUnauthorizedRecovery(method: HttpMethod, url: string): void {
    this.observeLog(url, { method }, 'HTTP 401 rejected the bearer token; refreshing it and retrying the request once');
  }

  /** Reject non-numeric or negative timeouts up front rather than letting axios silently disable the socket timer. */
  private static validateTimeoutMs(timeoutMs: number | undefined, label: string): number | undefined {
    if (timeoutMs === undefined) return undefined;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new ConfigurationError(`${label} timeoutMs must be a non-negative finite number`);
    }
    if (timeoutMs > HttpClient.MAX_TIMEOUT_MS) {
      throw new ConfigurationError(`${label} timeoutMs must not exceed ${HttpClient.MAX_TIMEOUT_MS}`);
    }
    return timeoutMs;
  }

  private handleRequestError(error: unknown): Error {
    if (error instanceof CantonError) return error;
    if (this.isTimeoutError(error)) {
      const method = error.config?.method?.toUpperCase() ?? 'GET';
      return new NetworkError(
        `Request timed out after ${error.config?.timeout ?? 'unknown'}ms without response data ` +
          `[request: ${method} ${this.redactEndpoint(error.config?.url ?? 'unknown')}]`,
        { transportCode: error.code }
      );
    }
    if (axios.isAxiosError(error)) {
      const status = error.response?.status;
      const { data, responseBody } = this.normalizeErrorResponseData(error.response?.data);
      const code = typeof data['code'] === 'string' ? data['code'] : undefined;
      const message = typeof data['message'] === 'string' ? data['message'] : undefined;
      const cause = typeof data['cause'] === 'string' ? data['cause'] : undefined;
      // Only accept plain objects for context, not arrays or null
      const context =
        typeof data['context'] === 'object' && data['context'] !== null && !Array.isArray(data['context'])
          ? data['context']
          : undefined;

      // Build error message with all available details
      let msg = `HTTP ${status}`;
      if (code) {
        msg += `: ${code}`;
      }
      if (message) {
        msg += ` - ${message}`;
      }
      // Include cause for DAML/Canton errors - this is the actionable info
      if (cause) {
        const truncatedCause =
          cause.length > HttpClient.CAUSE_TRUNCATE_LENGTH
            ? `${cause.substring(0, HttpClient.CAUSE_TRUNCATE_LENGTH)}...`
            : cause;
        msg += ` (cause: ${truncatedCause})`;
      }
      // Include context summary if available
      if (context) {
        const contextSummary = this.formatContextSummary(context as Record<string, unknown>);
        if (contextSummary) {
          msg += ` [context: ${contextSummary}]`;
        }
      }
      if (responseBody) {
        msg += ` (response body: ${this.formatResponseBodyForMessage(responseBody)})`;
      }

      // Non-standard bodies (e.g. reverse-proxy "404 page not found") rarely include Canton fields; the URL is the best repro hint.
      if (error.config?.url) {
        msg += ` [request: ${error.config.method ?? 'GET'} ${error.config.url}]`;
      }

      if (!error.response) {
        // Callers match on the `HTTP undefined` text above, so what went wrong is appended to it.
        return new NetworkError(
          `${msg} (no response: ${[error.code, error.message].filter(Boolean).join(' - ')})`,
          error.code !== undefined ? { transportCode: error.code } : undefined
        );
      }

      return new ApiError(msg, status, error.response.statusText, data);
    }
    return new NetworkError(`Request failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  /** Preserve structured Canton errors and wrap every other response shape in a type-safe object context. */
  private normalizeErrorResponseData(data: unknown): {
    readonly data: Record<string, unknown>;
    readonly responseBody?: string;
  } {
    if (this.isPlainObject(data)) return { data };
    if (data === undefined || data === null) return { data: {} };

    if (typeof data === 'string') return { data: { body: data }, responseBody: data };
    if (Buffer.isBuffer(data)) {
      const responseBody = `[binary response: ${data.byteLength} bytes]`;
      return { data: { body: responseBody }, responseBody };
    }

    try {
      const serialized: unknown = JSON.stringify(data);
      const responseBody = typeof serialized === 'string' ? serialized : Object.prototype.toString.call(data);
      return { data: { body: responseBody }, responseBody };
    } catch {
      const responseBody = Object.prototype.toString.call(data);
      return { data: { body: responseBody }, responseBody };
    }
  }

  private isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  }

  /** Escape control characters and bound unstructured server diagnostics before adding them to an error message. */
  private formatResponseBodyForMessage(body: string): string {
    const escapedBody = JSON.stringify(body).slice(1, -1);
    return escapedBody.length > HttpClient.RESPONSE_BODY_TRUNCATE_LENGTH
      ? `${escapedBody.slice(0, HttpClient.RESPONSE_BODY_TRUNCATE_LENGTH)}...`
      : escapedBody;
  }

  /** Formats a context object into a summary string. Shows up to MAX_CONTEXT_KEYS keys with truncated values. */
  private formatContextSummary(contextObj: Record<string, unknown>): string | undefined {
    const contextKeys = Object.keys(contextObj);
    if (contextKeys.length === 0) {
      return undefined;
    }

    return contextKeys
      .slice(0, HttpClient.MAX_CONTEXT_KEYS)
      .map((k) => {
        const v = contextObj[k];
        const vStr = this.stringifyContextValue(v);
        const truncatedValue =
          vStr.length > HttpClient.CONTEXT_VALUE_TRUNCATE_LENGTH
            ? `${vStr.substring(0, HttpClient.CONTEXT_VALUE_TRUNCATE_LENGTH)}...`
            : vStr;
        return `${k}=${truncatedValue}`;
      })
      .join(', ');
  }

  /** Safely converts a context value to a string representation. */
  private stringifyContextValue(v: unknown): string {
    if (typeof v === 'string') {
      return v;
    }
    if (v === null) {
      return 'null';
    }
    if (v === undefined) {
      return 'undefined';
    }
    try {
      const result = JSON.stringify(v);
      return typeof result === 'string' ? result : '[Object]';
    } catch {
      return '[Object]';
    }
  }

  /** Return true for transport failures that the SDK has historically classified as transient. */
  private isRetryableError(error: unknown): boolean {
    // A socket-inactivity timeout means the endpoint was already silent for the full configured `timeoutMs`.
    // Retrying wouldn't plausibly get a response inside the same short window, and doing so up to `maxAttempts`
    // times would let a consistently silent endpoint hang the caller for `maxAttempts * timeoutMs` instead of
    // roughly `timeoutMs`. Fail fast instead: the caller already gets a clear timeout error and can decide to
    // retry themselves with full visibility into total elapsed time.
    if (this.isTimeoutError(error)) return false;
    // Our own timeout enforcement (fetchBearerToken's token-fetch timer, AuthenticationManager's auth-request
    // timer) never goes through axios, so isTimeoutError() above doesn't see it; it rejects with a TimeoutError
    // instead. The same "already waited the full window" reasoning applies, so treat it identically.
    if (error instanceof TimeoutError) return false;
    if (axios.isAxiosError(error)) {
      const status = error.response?.status;
      const data = (error.response?.data ?? {}) as Record<string, unknown>;
      const code = typeof data['code'] === 'string' ? data['code'] : undefined;

      // A 404 is a definite answer (lookupExternalPartyTransferPreapproval reads it as "none"), never a transient
      // failure. 401 is recovered once outside this predicate when the request sent a bearer token; marking it
      // retryable here would repeat that recovery. 403 is never recovered.
      if (status === undefined || (status >= 500 && status < 600)) return true;
      if (status === 400 && code === 'UNKNOWN_CONTRACT_SYNCHRONIZERS') return true;
      if (status === 409 && code === 'SEQUENCER_BACKPRESSURE') return true;
      return false;
    }
    return error instanceof NetworkError;
  }

  private classifyRequestError(
    requestSemantics: RequestSemantics,
    error: Error,
    dispatched: boolean,
    retryable: boolean
  ): {
    readonly errorClassification: RequestErrorClassification;
    readonly outcomeCertainty: RequestOutcomeCertainty;
  } {
    if (!dispatched) {
      return { errorClassification: 'pre-dispatch-failure', outcomeCertainty: 'not-dispatched' };
    }
    if (requestSemantics === 'read') {
      return {
        errorClassification: retryable ? 'transient-read-failure' : 'definite-rejection',
        outcomeCertainty: 'definite',
      };
    }
    if (isDefiniteCantonMutationRejection(error)) {
      return { errorClassification: 'definite-rejection', outcomeCertainty: 'definite' };
    }
    return { errorClassification: 'ambiguous-mutation-outcome', outcomeCertainty: 'ambiguous' };
  }

  private toTerminalError(
    requestSemantics: RequestSemantics,
    method: HttpMethod,
    url: string,
    error: Error,
    attempts: readonly RequestAttemptSummary[]
  ): Error {
    if (requestSemantics === 'read' || method === 'GET' || !this.hasAmbiguousAttempt(attempts)) {
      return error;
    }

    const attemptIdentifiers = attempts.flatMap((attempt) =>
      attempt.identifier === undefined ? [] : [attempt.identifier]
    );
    return new UnknownMutationOutcomeError(
      {
        method,
        endpoint: this.redactEndpoint(url),
        attempts: attempts.length,
        ...(attemptIdentifiers.length > 0 ? { attemptIdentifiers } : {}),
      },
      error
    );
  }

  private preservePriorAmbiguity(
    requestSemantics: RequestSemantics,
    method: HttpMethod,
    url: string,
    error: Error,
    previousAttempts: readonly RequestAttemptSummary[]
  ): Error {
    return this.toTerminalError(requestSemantics, method, url, error, previousAttempts);
  }

  private hasAmbiguousAttempt(attempts: readonly RequestAttemptSummary[]): boolean {
    return attempts.some((attempt) => attempt.outcomeCertainty === 'ambiguous');
  }

  private normalizeCallbackError(error: unknown): Error {
    return error instanceof Error ? error : new NetworkError(`Request callback failed: ${String(error)}`);
  }

  private redactEndpoint(url: string): string {
    try {
      const parsed = new URL(url);
      return `${parsed.origin}${parsed.pathname}`;
    } catch {
      const queryIndex = url.search(/[?#]/u);
      return queryIndex < 0 ? url : url.slice(0, queryIndex);
    }
  }

  private redactAttemptIdentifier(identifier: string | undefined): string | undefined {
    if (identifier === undefined) return undefined;
    return identifier.slice(0, HttpClient.MAX_ATTEMPT_IDENTIFIER_LENGTH);
  }

  private isCanceledError(error: unknown): boolean {
    return axios.isCancel(error) || (axios.isAxiosError(error) && error.code === 'ERR_CANCELED');
  }

  /**
   * A socket-inactivity timeout never reaches the server response, so it must not be reported as an API error. Axios's
   * own configured `timeout` always surfaces as `ECONNABORTED` (its Node adapter never sets
   * `transitional.clarifyTimeoutError`, so it never uses `ETIMEDOUT` for this). A raw `ETIMEDOUT` is Node's
   * connect-phase failure code for a different, genuinely transient condition, so it is excluded here and stays
   * retryable.
   */
  private isTimeoutError(error: unknown): error is AxiosError {
    if (!axios.isAxiosError(error) || error.response !== undefined) return false;
    return error.code === 'ECONNABORTED';
  }
}
