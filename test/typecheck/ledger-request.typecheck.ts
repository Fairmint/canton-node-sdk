import { type LedgerApiRequestArgs, type LedgerApiRequestOptions, type LedgerJsonApiClient } from '../../src';

/**
 * The ledger port a ledger-neutral consumer types against: the shape DA's `LedgerProvider` from
 * `@canton-network/core-provider-ledger` also satisfies, so either can be passed where it is expected.
 */
interface CantonLedgerApi {
  request(
    args: {
      readonly method: 'ledgerApi';
      readonly params: {
        readonly requestMethod: string;
        readonly resource: string;
        readonly body?: unknown;
        readonly query?: unknown;
        readonly path?: unknown;
      };
    },
    options?: { signal?: AbortSignal; semantics?: 'read' | 'mutation' }
  ): Promise<unknown>;
}

declare const client: LedgerJsonApiClient;

// The client is a CantonLedgerApi with no glue.
export const api: CantonLedgerApi = client;

// The call shapes DA's provider is called with.
void client.request({ method: 'ledgerApi', params: { requestMethod: 'get', resource: '/v2/version' } });
void client.request(
  {
    method: 'ledgerApi',
    params: {
      requestMethod: 'post',
      resource: '/v2/parties/{party}',
      path: { party: 'alice::1220' },
      query: { verbose: true, parties: ['a', 'b'], pageSize: 10 },
      body: { partyIdHint: 'alice' },
    },
  },
  { semantics: 'read', signal: new AbortController().signal }
);

const args: LedgerApiRequestArgs = { method: 'ledgerApi', params: { requestMethod: 'delete', resource: '/v2/x' } };
const options: LedgerApiRequestOptions = { semantics: 'mutation' };
const result: Promise<unknown> = client.request(args, options);
void result;

// @ts-expect-error Only the ledgerApi method is served.
void client.request({ method: 'prepareExecute', params: { requestMethod: 'get', resource: '/v2/version' } });

// @ts-expect-error A resource is required.
void client.request({ method: 'ledgerApi', params: { requestMethod: 'get' } });

const version: LedgerApiRequestArgs = {
  method: 'ledgerApi',
  params: { requestMethod: 'get', resource: '/v2/version' },
};
// @ts-expect-error Semantics are read or mutation.
void client.request(version, { semantics: 'write' });
