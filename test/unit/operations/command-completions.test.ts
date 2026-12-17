import { CommandCompletions } from '../../../src/clients/ledger-json-api/operations/v2/commands/command-completions';
import type { BaseClient } from '../../../src/core';

describe('CommandCompletions', () => {
  it('posts empty parties and no userId, with limit and idle timeout as query parameters', async () => {
    const makePostRequest = jest.fn().mockResolvedValue({ completions: [] });
    const client = {
      getApiUrl: () => 'https://ledger.example',
      makePostRequest,
    } as unknown as BaseClient;

    await new CommandCompletions(client).execute({
      parties: [],
      beginExclusive: 10,
      limit: 50,
      streamIdleTimeoutMs: 1000,
    });

    expect(makePostRequest).toHaveBeenCalledWith(
      'https://ledger.example/v2/commands/command-completions?limit=50&stream_idle_timeout_ms=1000',
      { parties: [], beginExclusive: 10 },
      { contentType: 'application/json', includeBearerToken: true },
      expect.objectContaining({ requestSemantics: 'read' })
    );
  });
});
