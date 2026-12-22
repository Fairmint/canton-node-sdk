import { getClient } from './setup';

describe('LedgerJsonApiClient / IdentityProviders', () => {
  test('listIdentityProviderConfigs returns IDP list', async () => {
    const client = getClient();
    const response = await client.listIdentityProviderConfigs({});

    expect(response).toBeDefined();
    expect(response.identityProviderConfigs).toBeDefined();
    expect(Array.isArray(response.identityProviderConfigs)).toBe(true);
  });
});
