import { getClient } from './setup';

describe('ValidatorApiClient / ExternalParties', () => {
  test('listExternalPartySetupProposals returns proposals list', async () => {
    const client = getClient();

    const response = await client.listExternalPartySetupProposals();

    expect(Array.isArray(response.contracts)).toBe(true);
  });
});
