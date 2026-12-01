import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { LedgerJsonApiClient } from '../../../src/clients/ledger-json-api';
import {
  ApiError,
  CantonRuntime,
  UnknownMutationOutcomeError,
  ValidationError,
  type ClientConfig,
} from '../../../src/core';

interface Recorded {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

interface Reply {
  readonly status: number;
  readonly json?: unknown;
  /** Drop the connection without answering. */
  readonly hangUp?: boolean;
}

/** A participant stand-in on a local port: records every request and answers with `reply`. */
async function startParticipant(
  reply: (request: Recorded) => Reply
): Promise<{ url: string; requests: Recorded[]; close: () => Promise<void> }> {
  const requests: Recorded[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const recorded: Recorded = {
        method: request.method,
        url: request.url,
        authorization: request.headers.authorization,
        body: text.length > 0 ? (JSON.parse(text) as unknown) : undefined,
      };
      requests.push(recorded);
      const answer = reply(recorded);
      if (answer.hangUp === true) {
        request.socket.destroy();
        return;
      }
      response.writeHead(answer.status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(answer.json ?? {}));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: async () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function ledgerClient(apiUrl: string): LedgerJsonApiClient {
  const config: ClientConfig = {
    network: 'localnet',
    apis: {
      LEDGER_JSON_API: {
        apiUrl,
        auth: { grantType: 'client_credentials', clientId: 'ledger-client', bearerToken: 'static-token' },
      },
    },
  };
  return new LedgerJsonApiClient(new CantonRuntime(config));
}

/** Canton's JSON error body (`JsCantonError`). */
const CANTON_ERROR = {
  code: 'PARTY_ALREADY_EXISTS',
  cause: 'Party already exists: party alice::1220aa is already allocated on this node',
  correlationId: 'corr-1',
  traceId: 'trace-1',
  context: { participant: 'participant1' },
  resources: [],
  errorCategory: 7,
  grpcCodeValue: 6,
  retryInfo: '1 second',
  definiteAnswer: true,
};

describe('LedgerJsonApiClient.request', () => {
  let participant: Awaited<ReturnType<typeof startParticipant>> | undefined;

  afterEach(async () => {
    await participant?.close();
    participant = undefined;
  });

  it('sends a get with expanded, encoded path values and a query, authenticated, and resolves with the JSON', async () => {
    participant = await startParticipant(() => ({ status: 200, json: { partyDetails: [] } }));
    const client = ledgerClient(participant.url);

    const result = await client.request({
      method: 'ledgerApi',
      params: {
        requestMethod: 'GET',
        resource: '/v2/parties/{party}',
        path: { party: 'alice::1220aa/../x' },
        query: { identityProviderId: '', parties: ['a::1', 'b::2'], verbose: true, pageSize: 10, skipped: undefined },
      },
    });

    expect(result).toEqual({ partyDetails: [] });
    expect(participant.requests).toEqual([
      {
        method: 'GET',
        url: '/v2/parties/alice%3A%3A1220aa%2F..%2Fx?identityProviderId=&parties=a%3A%3A1&parties=b%3A%3A2&verbose=true&pageSize=10',
        authorization: 'Bearer static-token',
        body: undefined,
      },
    ]);
  });

  it('posts the body as JSON, and an empty object when there is none (as DA’s provider does)', async () => {
    participant = await startParticipant(() => ({ status: 200, json: { ok: true } }));
    const client = ledgerClient(participant.url);

    await client.request({
      method: 'ledgerApi',
      params: { requestMethod: 'post', resource: '/v2/parties', body: { partyIdHint: 'alice' } },
    });
    await client.request({ method: 'ledgerApi', params: { requestMethod: 'post', resource: '/v2/users' } });
    await client.request({
      method: 'ledgerApi',
      params: { requestMethod: 'patch', resource: '/v2/users/{user-id}', path: { 'user-id': 7 }, body: { a: 1 } },
    });
    await client.request({
      method: 'ledgerApi',
      params: { requestMethod: 'delete', resource: '/v2/users/{id}', path: { id: 'bob' } },
    });

    expect(participant.requests.map((r) => [r.method, r.url, r.body])).toEqual([
      ['POST', '/v2/parties', { partyIdHint: 'alice' }],
      ['POST', '/v2/users', {}],
      ['PATCH', '/v2/users/7', { a: 1 }],
      ['DELETE', '/v2/users/bob', undefined],
    ]);
  });

  it('throws ApiError with the HTTP status and the parsed Canton error body', async () => {
    participant = await startParticipant(() => ({ status: 409, json: CANTON_ERROR }));
    const client = ledgerClient(participant.url);

    const error = await client
      .request({ method: 'ledgerApi', params: { requestMethod: 'post', resource: '/v2/parties', body: {} } })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApiError);
    const apiError = error as ApiError;
    expect(apiError.status).toBe(409);
    expect(apiError.context).toEqual(CANTON_ERROR);
    expect(apiError.context).toMatchObject({
      code: 'PARTY_ALREADY_EXISTS',
      errorCategory: 7,
      grpcCodeValue: 6,
      definiteAnswer: true,
      retryInfo: '1 second',
    });
    expect(apiError.message).toContain('PARTY_ALREADY_EXISTS');
    // A definite rejection of a mutation is sent once.
    expect(participant.requests).toHaveLength(1);
  });

  it('throws ApiError with the status of a failed get', async () => {
    participant = await startParticipant(() => ({ status: 404, json: { code: 'CONTRACT_NOT_FOUND', cause: 'gone' } }));
    const client = ledgerClient(participant.url);

    await expect(
      client.request({
        method: 'ledgerApi',
        params: { requestMethod: 'get', resource: '/v2/contracts/{id}', path: { id: '00ab' } },
      })
    ).rejects.toMatchObject({ name: 'ApiError', status: 404, context: { code: 'CONTRACT_NOT_FOUND' } });
  });

  it('reports a mutation whose answer was lost as an unknown outcome, sent once', async () => {
    participant = await startParticipant(() => ({ status: 0, hangUp: true }));
    const client = ledgerClient(participant.url);

    await expect(
      client.request({ method: 'ledgerApi', params: { requestMethod: 'post', resource: '/v2/commands/submit' } })
    ).rejects.toBeInstanceOf(UnknownMutationOutcomeError);
    expect(participant.requests).toHaveLength(1);
  });

  it('maps semantics onto the request semantics: get reads, writes default to mutation, a POST read may say so', async () => {
    const client = ledgerClient('https://ledger.example.test');
    const get = jest.spyOn(client, 'makeGetRequest').mockResolvedValue({});
    const post = jest.spyOn(client, 'makePostRequest').mockResolvedValue({});
    const patch = jest.spyOn(client, 'makePatchRequest').mockResolvedValue({});
    const del = jest.spyOn(client, 'makeDeleteRequest').mockResolvedValue({});
    const { signal } = new AbortController();
    const config = { contentType: 'application/json', includeBearerToken: true };

    await client.request(
      { method: 'ledgerApi', params: { requestMethod: 'get', resource: '/v2/version' } },
      { signal }
    );
    await client.request(
      {
        method: 'ledgerApi',
        params: { requestMethod: 'post', resource: '/v2/state/active-contracts', body: { a: 1 } },
      },
      { semantics: 'read', signal }
    );
    await client.request({ method: 'ledgerApi', params: { requestMethod: 'post', resource: '/v2/parties' } });
    await client.request(
      { method: 'ledgerApi', params: { requestMethod: 'patch', resource: '/v2/users/u' } },
      { semantics: 'mutation' }
    );
    await client.request({ method: 'ledgerApi', params: { requestMethod: 'delete', resource: '/v2/users/u' } });

    expect(get).toHaveBeenCalledWith('https://ledger.example.test/v2/version', config, {
      signal,
      requestSemantics: 'read',
    });
    expect(post.mock.calls).toEqual([
      ['https://ledger.example.test/v2/state/active-contracts', { a: 1 }, config, { signal, requestSemantics: 'read' }],
      ['https://ledger.example.test/v2/parties', {}, config, { requestSemantics: 'mutation' }],
    ]);
    expect(patch).toHaveBeenCalledWith('https://ledger.example.test/v2/users/u', {}, config, {
      requestSemantics: 'mutation',
    });
    expect(del).toHaveBeenCalledWith('https://ledger.example.test/v2/users/u', config, {
      requestSemantics: 'mutation',
    });
  });

  it.each([
    ['another method', { method: 'prepareExecute', params: { requestMethod: 'get', resource: '/v2/version' } }],
    ['an unknown request method', { method: 'ledgerApi', params: { requestMethod: 'put', resource: '/v2/version' } }],
    ['a resource naming a host', { method: 'ledgerApi', params: { requestMethod: 'get', resource: '//evil/v2' } }],
    ['a full URL', { method: 'ledgerApi', params: { requestMethod: 'get', resource: 'https://evil/v2' } }],
    ['a query in the resource', { method: 'ledgerApi', params: { requestMethod: 'get', resource: '/v2/x?a=1' } }],
    [
      'a missing path value',
      { method: 'ledgerApi', params: { requestMethod: 'get', resource: '/v2/parties/{party}' } },
    ],
    [
      'an object path value',
      { method: 'ledgerApi', params: { requestMethod: 'get', resource: '/v2/p/{id}', path: { id: { a: 1 } } } },
    ],
    [
      'an empty path value',
      { method: 'ledgerApi', params: { requestMethod: 'get', resource: '/v2/p/{id}', path: { id: '' } } },
    ],
    [
      "a '.' path value",
      { method: 'ledgerApi', params: { requestMethod: 'get', resource: '/v2/users/{id}/rights', path: { id: '.' } } },
    ],
    [
      "a '..' path value",
      { method: 'ledgerApi', params: { requestMethod: 'get', resource: '/v2/users/{id}/rights', path: { id: '..' } } },
    ],
    [
      'an object query value',
      { method: 'ledgerApi', params: { requestMethod: 'get', resource: '/v2/p', query: { a: { b: 1 } } } },
    ],
    [
      'a query that is not an object',
      { method: 'ledgerApi', params: { requestMethod: 'get', resource: '/v2/p', query: 'a=1' } },
    ],
  ])('refuses %s before sending anything', async (_name, args) => {
    const client = ledgerClient('https://ledger.example.test');
    const get = jest.spyOn(client, 'makeGetRequest').mockResolvedValue({});
    await expect(client.request(args as Parameters<LedgerJsonApiClient['request']>[0])).rejects.toBeInstanceOf(
      ValidationError
    );
    expect(get).not.toHaveBeenCalled();
  });

  it('refuses a get sent as a mutation, and unknown semantics', async () => {
    const client = ledgerClient('https://ledger.example.test');
    const get = jest.spyOn(client, 'makeGetRequest').mockResolvedValue({});
    const post = jest.spyOn(client, 'makePostRequest').mockResolvedValue({});
    await expect(
      client.request(
        { method: 'ledgerApi', params: { requestMethod: 'get', resource: '/v2/version' } },
        {
          semantics: 'mutation',
        }
      )
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      client.request(
        { method: 'ledgerApi', params: { requestMethod: 'post', resource: '/v2/parties' } },
        {
          semantics: 'write' as 'mutation',
        }
      )
    ).rejects.toBeInstanceOf(ValidationError);
    expect(get).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });
});
