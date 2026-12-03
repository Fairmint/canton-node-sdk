import { LedgerJsonApiClient } from '../../../src/clients/ledger-json-api/LedgerJsonApiClient.generated';
import { GetParties } from '../../../src/clients/ledger-json-api/operations/v2/parties/get';
import { ListParties } from '../../../src/clients/ledger-json-api/operations/v2/parties/list';
import { ValidatorApiClient } from '../../../src/clients/validator-api/ValidatorApiClient.generated';
import { GetDsoPartyId } from '../../../src/clients/validator-api/operations/v0/scan-proxy/get-dso-party-id';
import { type BaseClient, CantonRuntime, type ClientConfig } from '../../../src/core';

function createFakeClient(): { readonly client: BaseClient; readonly makeGetRequest: jest.Mock } {
  const makeGetRequest = jest.fn().mockResolvedValue({ partyDetails: [], nextPageToken: '' });
  const client = {
    getApiUrl: (): string => 'https://api.example',
    getPartyId: (): string => 'party',
    makeGetRequest,
  } as unknown as BaseClient;
  return { client, makeGetRequest };
}

function createRuntimeConfig(apiType: 'LEDGER_JSON_API' | 'VALIDATOR_API'): ClientConfig {
  return {
    network: 'localnet',
    apis: {
      [apiType]: {
        apiUrl: 'https://api.example',
        auth: { grantType: 'client_credentials', clientId: '' },
      },
    },
  };
}

describe('custom ApiOperation execution options', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    {
      name: 'GetParties',
      execute: async (client: BaseClient, signal: AbortSignal): Promise<unknown> =>
        new GetParties(client).execute({}, { signal, retry: { kind: 'exact-body', maxAttempts: 2 } }),
    },
    {
      name: 'ListParties',
      execute: async (client: BaseClient, signal: AbortSignal): Promise<unknown> =>
        new ListParties(client).execute({}, { signal, retry: { kind: 'exact-body', maxAttempts: 2 } }),
    },
  ])('forwards signal and retry controls from $name to its HTTP request', async ({ execute }) => {
    const { client, makeGetRequest } = createFakeClient();
    const { signal } = new AbortController();

    await execute(client, signal);

    expect(makeGetRequest).toHaveBeenCalledTimes(1);
    expect(makeGetRequest.mock.calls[0]?.[2]).toEqual(
      expect.objectContaining({
        signal,
        requestSemantics: 'read',
        retry: expect.objectContaining({ kind: 'exact-body', maxAttempts: 2 }),
      })
    );
  });

  it('forwards options through generated Ledger JSON API and Validator API client methods', async () => {
    const getPartiesResult = { partyDetails: [], nextPageToken: '' };
    const getParties = jest.spyOn(GetParties.prototype, 'execute').mockResolvedValue(getPartiesResult);
    const listParties = jest.spyOn(ListParties.prototype, 'execute').mockResolvedValue(getPartiesResult);
    const getDsoPartyId = jest
      .spyOn(GetDsoPartyId.prototype, 'execute')
      .mockResolvedValue({ dso_party_id: 'DSO::1220abcd' });
    const ledgerClient = new LedgerJsonApiClient(new CantonRuntime(createRuntimeConfig('LEDGER_JSON_API')));
    const validatorClient = new ValidatorApiClient(new CantonRuntime(createRuntimeConfig('VALIDATOR_API')));
    const options = { signal: new AbortController().signal };

    await ledgerClient.getParties({}, options);
    await ledgerClient.listParties({}, options);
    await validatorClient.getDsoPartyId(options);

    expect(getParties).toHaveBeenCalledWith({}, options);
    expect(listParties).toHaveBeenCalledWith({}, options);
    expect(getDsoPartyId).toHaveBeenCalledWith(undefined, options);
  });

  it('has no validator member traffic-status method (the validator scan-proxy has no such route)', () => {
    const validatorClient = new ValidatorApiClient(new CantonRuntime(createRuntimeConfig('VALIDATOR_API')));

    expect('getMemberTrafficStatus' in validatorClient).toBe(false);
  });
});
