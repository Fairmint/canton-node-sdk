import { getClient } from './setup';

describe('ValidatorApiClient / ExternalParties', () => {
  test('listExternalPartySetupProposals returns proposals list', async () => {
    const client = getClient();

    const response = await client.listExternalPartySetupProposals();

    expect(response).toBeDefined();
    expect(response.contracts).toBeDefined();
    expect(Array.isArray(response.contracts)).toBe(true);
  });
});
