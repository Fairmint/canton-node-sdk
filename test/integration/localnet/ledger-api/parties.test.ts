import { getClient } from './setup';

describe('LedgerJsonApiClient / Parties', () => {
  test('listParties returns party list', async () => {
    const client = getClient();
    const response = await client.listParties({});

    expect(response).toBeDefined();
    expect(Array.isArray(response.partyDetails)).toBe(true);
  });

  test('getParticipantId returns participant identifier', async () => {
    const client = getClient();
    const response = await client.getParticipantId();

    expect(response).toBeDefined();
    expect(typeof response.participantId).toBe('string');
    expect(response.participantId.length).toBeGreaterThan(0);
  });
});
