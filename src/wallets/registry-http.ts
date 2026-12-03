/**
 * The HTTP plumbing a CIP-56 / CIP-0112 registry client needs, shared by Canton Coin's registry and the registries a
 * wallet is given by URL: one JSON request with a deadline, and a cached lookup that backs off after a failure.
 * Browser-safe: it uses an injectable `fetch` and sends only `content-type: application/json`.
 */
import { anySignal, awaitWithAbort, throwIfAborted } from './abort';
import type { FetchLike } from './da-utilities/client';
import { RegistryApiError, RegistryResponseError } from './errors';

/** After a failed lookup, the registry is not asked again for this long (the lookup answers undefined meanwhile). */
export const REGISTRY_FAILURE_BACKOFF_MS = 30_000;

/** One JSON request to a registry: `GET` without a body, `POST` with one. */
export type RegistryCall = (
  method: 'GET' | 'POST',
  path: string,
  body: object | undefined,
  signal: AbortSignal | undefined
) => Promise<unknown>;

/**
 * Requests to the registry at `baseUrl` (no trailing `/`), each aborted after `timeoutMs` (a custom `fetch` that
 * ignores the signal stops being waited for). `RegistryApiError` (naming `name`) for an error status,
 * `RegistryResponseError` for a timeout or a non-JSON answer; a `signal` abort rejects with a branded `AbortError`.
 */
export function registryCaller(options: {
  readonly baseUrl: string;
  readonly fetch: FetchLike;
  readonly timeoutMs: number;
  /** How errors name the registry (`The Canton Coin registry (Scan)`). */
  readonly name: string;
}): RegistryCall {
  const { baseUrl, fetch: fetchFn, timeoutMs, name } = options;
  return async (method, path, body, signal) => {
    const url = `${baseUrl}${path}`;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
    const combined = anySignal(signal, timeout.signal);
    try {
      const { response, text } = await awaitWithAbort(async () => {
        const answer = await fetchFn(url, {
          method,
          ...(body !== undefined && {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
          ...(combined.signal !== undefined && { signal: combined.signal }),
        });
        return { response: answer, text: await answer.text() };
      }, combined.signal);
      if (!response.ok) throw new RegistryApiError(response.status, text, url, name);
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new RegistryResponseError(`${name} returned non-JSON for ${url}`);
      }
    } catch (error) {
      if (timeout.signal.aborted && signal?.aborted !== true) {
        throw new RegistryResponseError(`${name} did not answer ${url} within ${timeoutMs / 1000} s`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      combined.release();
    }
  };
}

/** Resolves undefined after `ms`; `cancel` clears the timer. */
function after(ms: number): { readonly promise: Promise<undefined>; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

/** A shared lookup that remembers its answer (see {@link cachedLookup}). */
export interface CachedLookup<T> {
  /** The answer, once a lookup gave one. */
  readonly known: () => T | undefined;
  /** Whether a lookup has settled (answered or failed) at least once. */
  readonly settled: () => boolean;
  /** The answer, waiting at most `waitMs` (or until `signal` aborts); undefined when there is none yet. */
  readonly get: (signal: AbortSignal | undefined, waitMs: number) => Promise<T | undefined>;
}

/**
 * A cached, shared lookup: a defined answer is kept; a failure (an error, an undefined answer) is asked again only
 * after {@link REGISTRY_FAILURE_BACKOFF_MS}. A caller waits at most `waitMs`, or until its `signal` aborts.
 */
export function cachedLookup<T>(lookup: () => Promise<T | undefined>, now: () => number): CachedLookup<T> {
  let pending: Promise<T | undefined> | undefined;
  let answer: T | undefined;
  let retryAt = 0;
  let settled = false;
  return {
    known: () => answer,
    settled: () => settled,
    async get(signal, waitMs) {
      throwIfAborted(signal);
      if (pending === undefined) {
        if (now() < retryAt) return undefined;
        const request = lookup().catch(() => undefined);
        pending = request;
        void request.then((value) => {
          settled = true;
          if (value !== undefined) {
            answer = value;
          } else if (pending === request) {
            pending = undefined;
            retryAt = now() + REGISTRY_FAILURE_BACKOFF_MS;
          }
        });
      }
      const shared = pending;
      const wait = after(waitMs);
      const bounded = Promise.race([shared, wait.promise]).finally(() => wait.cancel());
      return signal === undefined ? bounded : awaitWithAbort(async () => bounded, signal);
    },
  };
}
