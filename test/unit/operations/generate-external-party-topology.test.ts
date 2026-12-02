import { LedgerJsonApiClient } from '../../../src/clients/ledger-json-api';
import { CantonRuntime, type ClientConfig } from '../../../src/core';

const config: ClientConfig = {
  network: 'localnet',
  authUrl: 'https://auth.example',
  apis: {
    LEDGER_JSON_API: {
      apiUrl: 'https://ledger.example.test',
      auth: { grantType: 'client_credentials', clientId: 'ledger-client', clientSecret: 'secret' },
    },
  },
};

const PUBLIC_KEY = {
  format: 'CRYPTO_KEY_FORMAT_DER_X509_SUBJECT_PUBLIC_KEY_INFO',
  keyData: 'a2V5',
  keySpec: 'SIGNING_KEY_SPEC_EC_CURVE25519',
};

describe('GenerateExternalPartyTopology', () => {
  it('sends protocolVersion (Ledger API 3.7) only when given', async () => {
    const client = new LedgerJsonApiClient(new CantonRuntime(config));
    const post = jest.spyOn(client, 'makePostRequest').mockResolvedValue({});
    const base = { synchronizer: 'sync::1220aa', partyHint: 'alice', publicKey: PUBLIC_KEY };

    await client.generateExternalPartyTopology(base);
    await client.generateExternalPartyTopology({ ...base, protocolVersion: 36 });

    const sent = {
      ...base,
      localParticipantObservationOnly: false,
      confirmationThreshold: 0,
    };
    expect(post.mock.calls[0]?.[0]).toBe('https://ledger.example.test/v2/parties/external/generate-topology');
    expect(post.mock.calls[0]?.[1]).toEqual(sent);
    expect(post.mock.calls[1]?.[1]).toEqual({ ...sent, protocolVersion: 36 });
  });

  it('refuses a protocolVersion that is not a positive integer', async () => {
    const client = new LedgerJsonApiClient(new CantonRuntime(config));
    const post = jest.spyOn(client, 'makePostRequest').mockResolvedValue({});

    await expect(
      client.generateExternalPartyTopology({
        synchronizer: 'sync::1220aa',
        partyHint: 'alice',
        publicKey: PUBLIC_KEY,
        protocolVersion: 0,
      })
    ).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });
});
