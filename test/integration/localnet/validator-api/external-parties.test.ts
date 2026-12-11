/**
 * ValidatorApiClient integration tests: External Party Operations
 *
 * Tests for external party management through the validator API.
 *
 * Note: These tests require the external party feature to be enabled in LocalNet.
 */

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
