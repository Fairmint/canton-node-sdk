import { ApiOperation } from '../../../../core/operations/ApiOperation';
import { ValidationError } from '../../../../core/errors';
import { type HttpRequestOptions, type RequestSemantics } from '../../../../core/http/request-retry';
import { type RequestConfig } from '../../../../core/types';

/** HTTP methods a generic Ledger JSON API request may use. */
export type LedgerApiRequestMethod = 'get' | 'post' | 'patch' | 'delete';

/**
 * One Ledger JSON API call, as `@canton-network/core-provider-ledger`'s `LedgerProvider` takes it: `{ method:
 * 'ledgerApi', params: { requestMethod, resource, body?, query?, path? } }`.
 *
 * - `requestMethod`: `get`, `post`, `patch` or `delete` (any case).
 * - `resource`: the endpoint path from the Ledger JSON API spec, such as `/v2/parties/{party}`; it starts with one `/`
 *   and never names a host.
 * - `path`: a value for each `{placeholder}` of `resource` (strings, numbers or booleans), URL-encoded.
 * - `query`: query parameters (strings, numbers, booleans, or arrays of them, repeated as `key=a&key=b`); `undefined` and
 *   `null` values are left out.
 * - `body`: the JSON body of a `post` or `patch` (`{}` when omitted, as DA's provider sends); ignored by `get` and
 *   `delete`.
 */
export interface LedgerApiRequestArgs {
  readonly method: 'ledgerApi';
  readonly params: {
    readonly requestMethod: string;
    readonly resource: string;
    readonly body?: unknown;
    readonly query?: unknown;
    readonly path?: unknown;
  };
}

/**
 * Controls for one {@link LedgerApiRequestArgs} call.
 *
 * `semantics` says whether the call may change ledger state, which decides how failures are retried and reported (see
 * `RequestSemantics`): `get` is always a `read`; `post`, `patch` and `delete` default to `mutation`, and a read sent as
 * a POST (`/v2/state/active-contracts`, `/v2/interactive-submission/prepare`) should say `read`. A mutation is never
 * retried, and one whose outcome cannot be known throws `UnknownMutationOutcomeError`.
 */
export interface LedgerApiRequestOptions {
  readonly signal?: AbortSignal;
  readonly semantics?: RequestSemantics;
}

type PathValue = string | number | boolean;
type QueryValue = string | number | boolean;

const METHODS: ReadonlySet<string> = new Set<LedgerApiRequestMethod>(['get', 'post', 'patch', 'delete']);
const PLACEHOLDER = /\{([^{}]+)\}/g;

/**
 * A generic Ledger JSON API request in the shape of DA's `LedgerProvider.request` (`AbstractLedgerProvider`), so this
 * client can stand in wherever a ledger provider is expected. It goes through this client's authentication, timeouts,
 * retry rules and error mapping: a failed request throws `ApiError` with the HTTP `status` and the parsed Canton error
 * body as `context` (`code`, `cause`, `errorCategory`, `grpcCodeValue`, `definiteAnswer`, `retryInfo`, ...), or
 * `UnknownMutationOutcomeError` / `NetworkError` when no answer arrived. Resolves with the parsed JSON response.
 */
export class Request extends ApiOperation<LedgerApiRequestArgs, unknown, LedgerApiRequestOptions> {
  public async execute(args: LedgerApiRequestArgs, options: LedgerApiRequestOptions = {}): Promise<unknown> {
    // Checked at run time too: JavaScript callers and other providers' callers are not bound by the types.
    const untyped: unknown = args;
    if (!isRecord(untyped) || untyped['method'] !== 'ledgerApi') {
      throw new ValidationError("Ledger API request: method must be 'ledgerApi'");
    }
    const { params } = args;
    if (!isRecord(params)) throw new ValidationError('Ledger API request: params must be an object');

    const method = requestMethod(params.requestMethod);
    const url = `${this.getApiUrl()}${expandResource(params.resource, params.path)}${queryString(params.query)}`;
    const config: RequestConfig = { contentType: 'application/json', includeBearerToken: true };
    const { signal, semantics } = options;
    const untypedSemantics: unknown = semantics;
    if (untypedSemantics !== undefined && untypedSemantics !== 'read' && untypedSemantics !== 'mutation') {
      throw new ValidationError("Ledger API request: semantics must be 'read' or 'mutation'");
    }
    const control = signal !== undefined ? { signal } : {};
    const writeOptions = <Body>(): HttpRequestOptions<Body> =>
      semantics === 'read' ? { ...control, requestSemantics: 'read' } : { ...control, requestSemantics: 'mutation' };

    switch (method) {
      case 'get':
        if (semantics === 'mutation') {
          throw new ValidationError('Ledger API request: a get request is always a read');
        }
        return this.makeGetRequest<unknown>(url, config, { ...control, requestSemantics: 'read' });
      case 'post':
        return this.makePostRequest<unknown>(url, params.body ?? {}, config, writeOptions());
      case 'patch':
        return this.makePatchRequest<unknown>(url, params.body ?? {}, config, writeOptions());
      case 'delete':
        return this.makeDeleteRequest<unknown>(url, config, writeOptions());
    }
  }
}

function requestMethod(value: unknown): LedgerApiRequestMethod {
  const method = typeof value === 'string' ? value.toLowerCase() : '';
  if (!METHODS.has(method)) {
    throw new ValidationError('Ledger API request: requestMethod must be get, post, patch or delete');
  }
  return method as LedgerApiRequestMethod;
}

/**
 * `resource` with each `{name}` replaced by the URL-encoded `path.name`; refuses a host, a missing value or a dot
 * segment.
 */
function expandResource(resource: unknown, path: unknown): string {
  if (typeof resource !== 'string' || !resource.startsWith('/') || resource.startsWith('//')) {
    throw new ValidationError("Ledger API request: resource must be an endpoint path starting with '/'");
  }
  if (/[?#]/.test(resource)) {
    throw new ValidationError('Ledger API request: pass query parameters in query, not in resource');
  }
  if (path !== undefined && path !== null && !isRecord(path)) {
    throw new ValidationError('Ledger API request: path must be an object');
  }
  const values: Record<string, unknown> = isRecord(path) ? path : {};
  const expanded = resource.replace(PLACEHOLDER, (_match, name: string) => {
    const value = Object.prototype.hasOwnProperty.call(values, name) ? values[name] : undefined;
    if (!isPathValue(value)) {
      throw new ValidationError(`Ledger API request: path.${name} must be a string, number or boolean`);
    }
    const text = String(value);
    if (text.length === 0) throw new ValidationError(`Ledger API request: path.${name} must not be empty`);
    // encodeURIComponent leaves '.' and '..' as they are, and the URL parser would resolve them as dot segments,
    // sending the request to another endpoint than the resource names.
    if (text === '.' || text === '..') {
      throw new ValidationError(`Ledger API request: path.${name} must not be '.' or '..'`);
    }
    return encodeURIComponent(text);
  });
  if (/[{}]/.test(expanded)) {
    throw new ValidationError('Ledger API request: resource has an unterminated placeholder');
  }
  return expanded;
}

/** `?key=value&...` (arrays repeat the key), or '' when there is nothing to send. */
function queryString(query: unknown): string {
  if (query === undefined || query === null) return '';
  if (!isRecord(query)) throw new ValidationError('Ledger API request: query must be an object');
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    const items: unknown[] = Array.isArray(value) ? value : [value];
    for (const item of items) {
      if (!isQueryValue(item)) {
        throw new ValidationError(
          `Ledger API request: query.${key} must be a string, number or boolean, or an array of them`
        );
      }
      search.append(key, String(item));
    }
  }
  const text = search.toString();
  return text.length === 0 ? '' : `?${text}`;
}

function isPathValue(value: unknown): value is PathValue {
  return (
    typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
  );
}

function isQueryValue(value: unknown): value is QueryValue {
  return isPathValue(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
