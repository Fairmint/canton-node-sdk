import {
  CIP103_ERROR_CODES,
  cip103ErrorCode,
  cip103NetworkId,
  cantonErrorOf,
  cip103SubmitError,
  cip103Wallet,
  DEFAULT_SUBMIT_TIMEOUT_MS,
  isDaNetwork,
  newCommandId,
  primaryAccount,
  reportsOtherNetwork,
  type Cip103PrepareExecuteParams,
  type Cip103Request,
  type Cip103Wallet,
} from '../../../src/wallets/cip103';
import { WalletError, WalletReadError, WalletSubmitError } from '../../../src/wallets/errors';
import type { ActiveContract, WalletSubmission } from '../../../src/wallets/types';
import { HOLDER, RpcError, scriptedProvider, type RecordingProvider } from './helpers';

/** The active contracts of one template, as one snapshot. */
async function list(wallet: Cip103Wallet, templateId: string): Promise<ActiveContract[]> {
  return (await wallet.readActiveContracts([templateId])).contracts;
}

const rpcError = (code: number, message: string): RpcError => new RpcError(code, message);

const DISCLOSED = { contractId: '00d', templateId: 'p:M:E', createdEventBlob: 'blob', synchronizerId: 'sync::1220' };

/** A `JsGetActiveContractsResponse` holding one active contract. */
const acsEntry = (createdEvent: Record<string, unknown>): unknown => ({
  workflowId: '',
  contractEntry: {
    JsActiveContract: { createdEvent, synchronizerId: 'global-domain::1220ee', reassignmentCounter: 0 },
  },
});

/** A provider serving the ledger end at `offset` and `acs` (or its thrown error) for the unpaged ACS read. */
function ledger(acs: () => unknown, offset: unknown = 42): RecordingProvider {
  return scriptedProvider({
    ledgerApi: (params) => ((params as { resource: string }).resource === '/v2/state/ledger-end' ? { offset } : acs()),
  });
}

const resources = (provider: { requests: Cip103Request[] }): string[] =>
  provider.requests.map((r) => (r.method === 'ledgerApi' ? r.params.resource : r.method));

const submission: WalletSubmission = {
  commands: [{ ExerciseCommand: { templateId: '#a:B:C', contractId: '00c', choice: 'Go', choiceArgument: {} } }],
  disclosedContracts: [DISCLOSED],
};

/** The params of the provider's only `prepareExecuteAndWait`. */
function submitted(provider: { requests: Cip103Request[] }): Cip103PrepareExecuteParams {
  const [request] = provider.requests;
  if (request?.method !== 'prepareExecuteAndWait') throw new Error('no prepareExecuteAndWait');
  return request.params;
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('primaryAccount', () => {
  it('reads the primary account, keeping only the fields the wallet sent', async () => {
    const provider = scriptedProvider({
      getPrimaryAccount: () => ({
        primary: true,
        partyId: HOLDER,
        status: 'allocated',
        publicKey: 'ab',
        networkId: 'canton:devnet',
        namespace: '',
      }),
    });
    await expect(primaryAccount(provider)).resolves.toEqual({
      partyId: HOLDER,
      publicKey: 'ab',
      networkId: 'canton:devnet',
    });
    expect(provider.requests).toEqual([{ method: 'getPrimaryAccount' }]);
  });

  it('refuses an account without a party', async () => {
    const provider = scriptedProvider({ getPrimaryAccount: () => ({ primary: true }) });
    await expect(primaryAccount(provider)).rejects.toBeInstanceOf(WalletReadError);
  });

  it('reports a provider that is not connected with its CIP-0103 code', async () => {
    const provider = scriptedProvider({
      getPrimaryAccount: () => {
        throw rpcError(4100, 'No authorized account');
      },
    });
    const error = await primaryAccount(provider).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WalletReadError);
    expect(error).toMatchObject({ code: 4100 });
    expect((error as Error).message).toBe(
      'The wallet did not return its primary account: No authorized account (CIP-0103 4100 Unauthorized)'
    );
  });
});

describe('cip103Wallet reads', () => {
  const createdEvent = {
    contractId: '00c',
    templateId: 'pkg:Utility.Registry.App.V0.Model.Mint:MintOffer',
    createArgument: { operator: 'op' },
    createdEventBlob: 'blob',
    signatories: ['provider::1220bb', 7, ''],
    packageName: 'utility-registry-app-v0',
    interfaceViews: [{ interfaceId: 'pkg:A:B', viewStatus: { code: 0 }, viewValue: { x: 1 } }],
  };
  const MINT_OFFER = '#utility-registry-app-v0:Utility.Registry.App.V0.Model.Mint:MintOffer';

  it('reads the ledger end, then one unpaged ACS read at that offset, for the party only, by template', async () => {
    const provider = ledger(() => [acsEntry(createdEvent), { contractEntry: { JsEmpty: {} } }]);
    const contracts = await list(cip103Wallet(provider, HOLDER), MINT_OFFER);
    expect(contracts).toEqual([
      {
        contractId: '00c',
        templateId: 'pkg:Utility.Registry.App.V0.Model.Mint:MintOffer',
        packageName: 'utility-registry-app-v0',
        // Non-party entries are dropped; the blob is not read.
        signatories: ['provider::1220bb'],
        createArgument: { operator: 'op' },
        synchronizerId: 'global-domain::1220ee',
        interfaceViews: [{ interfaceId: 'pkg:A:B', viewStatusCode: 0, viewValue: { x: 1 } }],
      },
    ]);
    expect(provider.requests).toEqual([
      { method: 'ledgerApi', params: { requestMethod: 'get', resource: '/v2/state/ledger-end' } },
      {
        method: 'ledgerApi',
        params: {
          requestMethod: 'post',
          resource: '/v2/state/active-contracts',
          // Exactly these two fields: no top-level verbose next to eventFormat.
          body: {
            activeAtOffset: 42,
            eventFormat: {
              verbose: false,
              filtersByParty: {
                [HOLDER]: {
                  cumulative: [
                    {
                      identifierFilter: {
                        TemplateFilter: { value: { templateId: MINT_OFFER, includeCreatedEventBlob: false } },
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      },
    ]);
  });

  it('sends an interface filter with its view flag, and keeps well-formed interface views only', async () => {
    const provider = ledger(() => [
      acsEntry({
        ...createdEvent,
        interfaceViews: [
          { interfaceId: 'pkg:A:B', viewStatus: { code: 0 }, viewValue: { x: 1 } },
          { interfaceId: 'pkg:A:Failed', viewStatus: { code: 3, message: 'no' } },
          { interfaceId: 'pkg:A:NoStatus', viewValue: { x: 1 } },
          { interfaceId: '', viewStatus: { code: 0 }, viewValue: {} },
          'not a view',
        ],
      }),
    ]);
    const { contracts } = await cip103Wallet(provider, HOLDER).readActiveContracts([
      { interfaceId: '#splice-api-token-holding-v1:Splice.Api.Token.HoldingV1:Holding', includeInterfaceView: true },
      { interfaceId: '#p:M:I' },
      MINT_OFFER,
    ]);
    expect(contracts[0]?.interfaceViews).toEqual([
      { interfaceId: 'pkg:A:B', viewStatusCode: 0, viewValue: { x: 1 } },
      { interfaceId: 'pkg:A:Failed', viewStatusCode: 3, viewValue: null },
    ]);
    const { body } = (provider.requests[1] as { params: { body: Record<string, unknown> } }).params;
    expect(body).toEqual({
      activeAtOffset: 42,
      eventFormat: {
        verbose: false,
        filtersByParty: {
          [HOLDER]: {
            cumulative: [
              {
                identifierFilter: {
                  InterfaceFilter: {
                    value: {
                      interfaceId: '#splice-api-token-holding-v1:Splice.Api.Token.HoldingV1:Holding',
                      includeInterfaceView: true,
                      includeCreatedEventBlob: false,
                    },
                  },
                },
              },
              {
                identifierFilter: {
                  InterfaceFilter: {
                    value: { interfaceId: '#p:M:I', includeInterfaceView: false, includeCreatedEventBlob: false },
                  },
                },
              },
              {
                identifierFilter: {
                  TemplateFilter: { value: { templateId: MINT_OFFER, includeCreatedEventBlob: false } },
                },
              },
            ],
          },
        },
      },
    });
  });

  it('skips a contract without a package name, and reads one without signatories as signed by no one', async () => {
    const provider = ledger(() => [
      acsEntry({ ...createdEvent, contractId: '00a', packageName: undefined }),
      acsEntry({ ...createdEvent, contractId: '00b', packageName: '' }),
      acsEntry({ ...createdEvent, signatories: undefined }),
    ]);
    const contracts = await list(cip103Wallet(provider, HOLDER), '#p:M:E');
    expect(contracts.map((c) => [c.contractId, c.signatories])).toEqual([['00c', []]]);
  });

  it('reads every template in one cumulative filter and returns the snapshot offset', async () => {
    const event = (contractId: string, templateId: string): Record<string, unknown> => ({
      contractId,
      templateId,
      packageName: 'p',
      createArgument: {},
      signatories: [HOLDER],
    });
    const provider = ledger(() => [acsEntry(event('00a', 'p:M:A')), acsEntry(event('00b', 'p:M:B'))], 7);
    const snapshot = await cip103Wallet(provider, HOLDER).readActiveContracts(['#p:M:A', '#p:M:B']);
    expect(snapshot.offset).toBe(7);
    expect(snapshot.contracts.map((c) => c.contractId)).toEqual(['00a', '00b']);
    const read = provider.requests[1];
    const body = read?.method === 'ledgerApi' ? read.params.body : undefined;
    expect(body).toMatchObject({
      eventFormat: {
        filtersByParty: {
          [HOLDER]: {
            cumulative: [
              { identifierFilter: { TemplateFilter: { value: { templateId: '#p:M:A' } } } },
              { identifierFilter: { TemplateFilter: { value: { templateId: '#p:M:B' } } } },
            ],
          },
        },
      },
    });
    expect(JSON.stringify(body)).not.toContain('filtersForAnyParty');
  });

  it('refuses an empty template list without asking the wallet', async () => {
    const provider = scriptedProvider({});
    await expect(cip103Wallet(provider, HOLDER).readActiveContracts([])).rejects.toBeInstanceOf(TypeError);
    expect(provider.requests).toEqual([]);
  });

  it.each([
    ['no ledger end', 'x', []],
    ['an answer that is not a list', 1, { activeContracts: [] }],
    ['an unknown entry', 1, [{ template_id: 'x' }]],
    ['an active contract without ids', 1, [acsEntry({ templateId: 'x', packageName: 'p' })]],
    ['an active contract without createdEvent', 1, [{ contractEntry: { JsActiveContract: {} } }]],
  ])('fails on %s', async (_label, offset, acs) => {
    await expect(
      list(
        cip103Wallet(
          ledger(() => acs, offset),
          HOLDER
        ),
        '#a:B:C'
      )
    ).rejects.toBeInstanceOf(WalletReadError);
  });

  it('reports a refused ledger API call with its code, once', async () => {
    const provider = scriptedProvider({
      ledgerApi: () => {
        throw rpcError(4200, 'not allowed');
      },
    });
    const error = await list(cip103Wallet(provider, HOLDER), '#a:B:C').catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'WalletReadError', code: 4200, rateLimited: false });
    expect((error as Error).message).toBe(
      "The wallet's ledgerApi GET /v2/state/ledger-end failed: not allowed (CIP-0103 4200 Unsupported Method)"
    );
    expect(provider.requests).toHaveLength(1);
  });

  it('makes no second request when the ACS read fails', async () => {
    const provider = ledger(() => {
      throw rpcError(-32002, 'Ledger access unavailable');
    });
    const error = await list(cip103Wallet(provider, HOLDER), '#a:B:C').catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'WalletReadError', code: -32002, rateLimited: false });
    expect((error as Error).message).toBe(
      "The wallet's ledgerApi POST /v2/state/active-contracts failed: Ledger access unavailable (CIP-0103 -32002 Resource unavailable)"
    );
    expect(resources(provider)).toEqual(['/v2/state/ledger-end', '/v2/state/active-contracts']);
  });

  // Canton answers 413 with JsonApiErrors.MaximumNumberOfElements (JSON_API_MAXIMUM_LIST_ELEMENTS_NUMBER_REACHED).
  it.each([
    [
      'its cause in the message',
      rpcError(-32603, 'The number of matching elements (201) is greater than the node limit (200).'),
    ],
    [
      'its error id in the data',
      new RpcError(-32002, 'Ledger access unavailable', {
        code: 'JSON_API_MAXIMUM_LIST_ELEMENTS_NUMBER_REACHED',
        cause: '…',
      }),
    ],
  ])("names the participant's list limit when the read hits it (%s)", async (_label, refusal) => {
    const provider = ledger(() => {
      throw refusal;
    });
    const error = await list(cip103Wallet(provider, HOLDER), '#a:B:C').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WalletReadError);
    expect(error).toMatchObject({ code: refusal.code, rateLimited: false });
    expect((error as Error).message).toMatch(
      /^The wallet party has more matching contracts than the participant returns in one list \(its http-list-max-elements-limit, 200 by default\), so the wallet cannot be read: /
    );
    expect(provider.requests).toHaveLength(2);
  });
});

describe('cip103Wallet reads under a wallet rate limit', () => {
  /** Answers -32005 for the first `limited` ledgerApi calls, then serves an empty ledger. */
  function rateLimited(limited: number, error = rpcError(-32005, 'Limit exceeded')): ReturnType<typeof ledger> {
    let calls = 0;
    return scriptedProvider({
      ledgerApi: (params) => {
        calls += 1;
        if (calls <= limited) throw error;
        return (params as { resource: string }).resource === '/v2/state/ledger-end' ? { offset: 3 } : [];
      },
    });
  }

  function clock(): { sleep: (ms: number) => Promise<void>; waits: number[] } {
    const waits: number[] = [];
    return {
      waits,
      sleep: async (ms) => {
        waits.push(ms);
      },
    };
  }

  it('backs off exponentially with jitter, then succeeds', async () => {
    const provider = rateLimited(3);
    const { sleep, waits } = clock();
    const randoms = [0, 1, 0.5];
    const contracts = await list(
      cip103Wallet(provider, HOLDER, {
        readRetry: { sleep, random: () => randoms.shift() ?? 0 },
      }),
      '#a:B:C'
    );
    expect(contracts).toEqual([]);
    // 500 ms × [0.5, 1], 1000 ms × [0.5, 1], 2000 ms × [0.5, 1].
    expect(waits).toEqual([250, 1000, 1500]);
    expect(resources(provider)).toEqual([
      '/v2/state/ledger-end',
      '/v2/state/ledger-end',
      '/v2/state/ledger-end',
      '/v2/state/ledger-end',
      '/v2/state/active-contracts',
    ]);
  });

  it('fails with a rate-limited WalletReadError after the last retry', async () => {
    const provider = rateLimited(Number.POSITIVE_INFINITY);
    const { sleep, waits } = clock();
    const error = await list(cip103Wallet(provider, HOLDER, { readRetry: { sleep, random: () => 1 } }), '#a:B:C').catch(
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(WalletReadError);
    expect(error).toMatchObject({ code: -32005, rateLimited: true });
    expect((error as Error).message).toBe(
      'The wallet rate-limited its ledger reads: ledgerApi GET /v2/state/ledger-end answered Limit exceeded (CIP-0103 -32005 Limit exceeded) on all 5 attempts, backing off 7.5 s in total. Wait a moment, then retry.'
    );
    expect(waits).toEqual([500, 1000, 2000, 4000]);
    expect(provider.requests).toHaveLength(5);
  });

  it('can be told not to retry', async () => {
    const provider = rateLimited(1);
    const error = await list(cip103Wallet(provider, HOLDER, { readRetry: { delaysMs: [] } }), '#a:B:C').catch(
      (e: unknown) => e
    );
    expect(error).toMatchObject({ rateLimited: true });
    expect((error as Error).message).toBe(
      'The wallet rate-limited its ledger reads: ledgerApi GET /v2/state/ledger-end answered Limit exceeded (CIP-0103 -32005 Limit exceeded). Wait a moment, then retry.'
    );
    expect(provider.requests).toHaveLength(1);
  });

  it("backs off on a provider's rate-limit quirk (-32603 'status 429'), and reports it as -32005", async () => {
    const quirk = rpcError(-32603, 'Session verification failed with status 429.');
    const { sleep, waits } = clock();
    await expect(
      list(cip103Wallet(rateLimited(2, quirk), HOLDER, { readRetry: { sleep, random: () => 0 } }), '#a:B:C')
    ).resolves.toEqual([]);
    expect(waits).toEqual([250, 500]);

    const error = await list(
      cip103Wallet(rateLimited(Number.POSITIVE_INFINITY, quirk), HOLDER, {
        readRetry: { delaysMs: [] },
      }),
      '#a:B:C'
    ).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'WalletReadError', code: -32005, rateLimited: true });
    expect((error as Error).message).toContain('Session verification failed with status 429. (CIP-0103 -32603');
  });

  it.each([
    ['another internal error', rpcError(-32603, 'Session verification failed with status 500.')],
    ["'status 429' under another code", rpcError(-32002, 'status 429')],
  ])('does not retry %s', async (_label, error) => {
    const { sleep, waits } = clock();
    await expect(
      list(cip103Wallet(rateLimited(1, error), HOLDER, { readRetry: { sleep } }), '#a:B:C')
    ).rejects.toMatchObject({ code: error.code, rateLimited: false });
    expect(waits).toEqual([]);
  });

  it('never retries a submission the wallet rate-limited', async () => {
    const provider = scriptedProvider({
      prepareExecuteAndWait: () => {
        throw rpcError(-32005, 'Limit exceeded');
      },
    });
    const { sleep, waits } = clock();
    await expect(cip103Wallet(provider, HOLDER, { readRetry: { sleep } }).submit(submission)).rejects.toMatchObject({
      name: 'WalletSubmitError',
      outcome: 'unknown',
      code: -32005,
    });
    expect(provider.requests).toHaveLength(1);
    expect(waits).toEqual([]);
  });
});

describe('cip103Wallet.submit', () => {
  it('sends prepareExecuteAndWait as the party with a fresh UUID command id, and returns the update id', async () => {
    const provider = scriptedProvider({
      prepareExecuteAndWait: (params) => ({
        tx: {
          status: 'executed',
          commandId: (params as { commandId: string }).commandId,
          payload: { updateId: 'u-1', completionOffset: 7 },
        },
      }),
    });
    const wallet = cip103Wallet(provider, HOLDER);
    const result = await wallet.submit(submission);
    const params = submitted(provider);
    expect(params).toEqual({
      commandId: expect.stringMatching(UUID_V4),
      commands: submission.commands,
      disclosedContracts: [DISCLOSED],
      actAs: [HOLDER],
    });
    expect(result).toEqual({ updateId: 'u-1', commandId: params.commandId });
    await wallet.submit(submission);
    const second = provider.requests[1];
    expect(second?.method === 'prepareExecuteAndWait' && second.params.commandId).not.toBe(params.commandId);
  });

  it("omits empty disclosures, and returns the sent command id when the wallet's answer has none", async () => {
    const provider = scriptedProvider({
      prepareExecuteAndWait: () => ({ tx: { status: 'executed', payload: { updateId: 'u' } } }),
    });
    const result = await cip103Wallet(provider, HOLDER).submit({ commands: submission.commands });
    const params = submitted(provider);
    expect(params).not.toHaveProperty('disclosedContracts');
    expect(result).toEqual({ updateId: 'u', commandId: params.commandId });
  });

  it.each([
    [4001, 'rejected-by-user'],
    [-32003, 'failed'],
    [4100, 'unknown'],
    [4200, 'failed'],
    [4900, 'unknown'],
    [4901, 'unknown'],
    [-32700, 'failed'],
    [-32600, 'failed'],
    [-32601, 'failed'],
    [-32602, 'failed'],
    [-32000, 'failed'],
    [-32004, 'failed'],
    [-32001, 'unknown'],
    [-32002, 'unknown'],
    [-32005, 'unknown'],
    [-32603, 'unknown'],
    [1234, 'unknown'],
  ] as const)('maps provider error %i to %s, with the command id', async (code, outcome) => {
    const provider = scriptedProvider({
      prepareExecuteAndWait: () => {
        throw rpcError(code, 'nope');
      },
    });
    const error = await cip103Wallet(provider, HOLDER)
      .submit(submission)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WalletSubmitError);
    const { commandId } = submitted(provider);
    expect(error).toMatchObject({ outcome, code, commandId });
    expect((error as Error).message.includes(`Command id: ${commandId}.`)).toBe(outcome === 'unknown');
    expect(provider.requests).toHaveLength(1);
  });

  describe('deadline', () => {
    /** A provider whose `prepareExecuteAndWait` answers only when the returned `answer`/`fail` is called. */
    function lateProvider(): {
      provider: RecordingProvider;
      answer: () => void;
      fail: (error: unknown) => void;
    } {
      let answer: () => void = () => undefined;
      let fail: (error: unknown) => void = () => undefined;
      const provider = scriptedProvider({
        prepareExecuteAndWait: async (params) =>
          new Promise((resolve, reject) => {
            answer = () =>
              resolve({
                tx: {
                  status: 'executed',
                  commandId: (params as { commandId: string }).commandId,
                  payload: { updateId: 'late' },
                },
              });
            fail = reject;
          }),
      });
      return { provider, answer: () => answer(), fail: (error) => fail(error) };
    }

    it('waits 6 minutes by default, a minute past Loop, and says so', async () => {
      expect(DEFAULT_SUBMIT_TIMEOUT_MS).toBe(360_000);
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'queueMicrotask', 'nextTick'] });
      try {
        const { provider } = lateProvider();
        const pending = cip103Wallet(provider, HOLDER)
          .submit(submission)
          .catch((e: unknown) => e);
        await jest.advanceTimersByTimeAsync(DEFAULT_SUBMIT_TIMEOUT_MS - 1);
        let settled = false;
        void pending.then(() => {
          settled = true;
        });
        await jest.advanceTimersByTimeAsync(0);
        expect(settled).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        expect(await pending).toMatchObject({ outcome: 'unknown', category: 'timeout' });
        expect(((await pending) as Error).message).toMatch(/^The wallet did not answer within 6 minutes:/);
      } finally {
        jest.useRealTimers();
      }
    });

    it('rejects an unanswered submission as unknown (timeout) with its command id, and tells of a late answer', async () => {
      const { provider, answer } = lateProvider();
      const onLateSettle = jest.fn();
      const error = await cip103Wallet(provider, HOLDER, { submitTimeoutMs: 20, onLateSettle })
        .submit(submission)
        .catch((e: unknown) => e);
      const { commandId } = submitted(provider);
      expect(error).toBeInstanceOf(WalletSubmitError);
      expect(error).toMatchObject({ outcome: 'unknown', category: 'timeout', commandId });
      expect((error as Error).message).toBe(
        `The wallet did not answer within 0.02 seconds: the prompt was not answered, or the wallet dropped it. It may or may not have been submitted. The outcome is unknown: do not resubmit blindly; check the wallet for the result first. Command id: ${commandId}.`
      );
      expect(onLateSettle).not.toHaveBeenCalled();
      answer();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(onLateSettle).toHaveBeenCalledTimes(1);
    });

    it('leaves no unhandled rejection when the wallet rejects after the deadline', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const { provider, fail } = lateProvider();
        const onLateSettle = jest.fn(() => {
          throw new Error('listener failed');
        });
        await expect(
          cip103Wallet(provider, HOLDER, { submitTimeoutMs: 10, onLateSettle }).submit(submission)
        ).rejects.toMatchObject({ category: 'timeout' });
        fail(rpcError(4001, 'rejected'));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(onLateSettle).toHaveBeenCalledTimes(1);
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('answers as before within the deadline', async () => {
      const { provider, answer } = lateProvider();
      const onLateSettle = jest.fn();
      const pending = cip103Wallet(provider, HOLDER, { submitTimeoutMs: 120_000, onLateSettle }).submit(submission);
      await new Promise((resolve) => setTimeout(resolve, 0));
      answer();
      await expect(pending).resolves.toMatchObject({ updateId: 'late' });
      expect(onLateSettle).not.toHaveBeenCalled();
    });

    it('refuses the next submission without sending it until the wallet answers the one it gave up on', async () => {
      const { provider, answer } = lateProvider();
      const wallet = cip103Wallet(provider, HOLDER, { submitTimeoutMs: 20 });
      await expect(wallet.submit(submission)).rejects.toMatchObject({ category: 'timeout' });
      const { commandId } = submitted(provider);
      const refused = await wallet.submit(submission).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(WalletError);
      expect(refused).toMatchObject({ code: 'busy' });
      expect((refused as Error).message).toMatch(
        new RegExp(
          `has not answered the transaction it was given at .+Z \\(command id ${commandId}\\).+nothing was submitted`
        )
      );
      expect(provider.requests).toHaveLength(1);
      answer();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const next = wallet.submit(submission);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(provider.requests).toHaveLength(2);
      answer();
      await expect(next).resolves.toMatchObject({ updateId: 'late' });
    });

    it('refuses it from any wallet on the same provider: a reconnect or another party makes a new one', async () => {
      const { provider, answer } = lateProvider();
      await expect(cip103Wallet(provider, HOLDER, { submitTimeoutMs: 20 }).submit(submission)).rejects.toMatchObject({
        category: 'timeout',
      });
      await expect(cip103Wallet(provider, HOLDER).submit(submission)).rejects.toMatchObject({ code: 'busy' });
      const other = cip103Wallet(provider, 'other::1220');
      await expect(other.submit(submission)).rejects.toMatchObject({ code: 'busy' });
      expect(provider.requests).toHaveLength(1);
      // Another provider is another wallet.
      const elsewhere = lateProvider();
      const sent = cip103Wallet(elsewhere.provider, HOLDER).submit(submission);
      elsewhere.answer();
      await expect(sent).resolves.toMatchObject({ updateId: 'late' });

      answer();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const next = other.submit(submission);
      answer();
      await expect(next).resolves.toMatchObject({ updateId: 'late' });
      expect(provider.requests).toHaveLength(2);
    });

    it('stops refusing after another deadline when the wallet never answers', async () => {
      const { provider } = lateProvider();
      const wallet = cip103Wallet(provider, HOLDER, { submitTimeoutMs: 20 });
      await expect(wallet.submit(submission)).rejects.toMatchObject({ category: 'timeout' });
      await expect(wallet.submit(submission)).rejects.toMatchObject({ code: 'busy' });
      await new Promise((resolve) => setTimeout(resolve, 30));
      await expect(wallet.submit(submission)).rejects.toMatchObject({ category: 'timeout' });
      expect(provider.requests).toHaveLength(2);
    });

    it.each([0, -5, 2.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31])('refuses submitTimeoutMs %p', (ms) => {
      expect(() => cip103Wallet(scriptedProvider({}), HOLDER, { submitTimeoutMs: ms })).toThrow(TypeError);
    });
  });

  it('says not to resubmit when the outcome is unknown, and names the command id', () => {
    const error = cip103SubmitError(new Error('timed out'), 'cmd-1');
    expect(error).toMatchObject({ outcome: 'unknown', commandId: 'cmd-1' });
    expect(error.code).toBeUndefined();
    expect(error.message).toBe(
      'The wallet did not confirm the transaction: timed out. The outcome is unknown: do not resubmit blindly; check the wallet for the result first. Command id: cmd-1.'
    );
  });

  it('names the CIP-0103 code in every message', () => {
    expect(cip103SubmitError(rpcError(4200, 'x'), 'c').message).toBe(
      'The wallet refused the request, so nothing was submitted: x (CIP-0103 4200 Unsupported Method)'
    );
    expect(cip103SubmitError(rpcError(4100, 'Session changed during transaction'), 'c').message).toBe(
      'The wallet lost or changed its session during the request; it may or may not have been submitted: Session changed during transaction (CIP-0103 4100 Unauthorized). The outcome is unknown: do not resubmit blindly; check the wallet for the result first. Command id: c.'
    );
    expect(cip103SubmitError(rpcError(4001, 'no'), 'c').message).toBe(
      'The user rejected the transaction in the wallet: no (CIP-0103 4001 User Rejected Request)'
    );
    expect(cip103SubmitError(rpcError(-32003, 'bad'), 'c').message).toBe(
      'The ledger rejected the transaction: bad (CIP-0103 -32003 Transaction rejected)'
    );
    expect(cip103SubmitError({ code: 777, message: 'odd' }, 'c').message).toMatch(
      /^The wallet did not confirm the transaction: odd \(CIP-0103 777\)\./
    );
  });

  it.each([
    [4001, 'user-rejected'],
    [4200, 'wallet-refused'],
    [-32602, 'wallet-refused'],
    [4100, 'session'],
    [4900, 'session'],
    [-32005, 'rate-limited'],
    [-32003, 'ledger-rejected'],
    [-32002, 'unavailable'],
    [-32603, 'internal'],
    [1234, 'unknown'],
  ] as const)('gives provider error %i the category %s when it names no Canton error', (code, category) => {
    const error = cip103SubmitError(rpcError(code, 'nope'), 'c');
    expect(error.category).toBe(category);
    expect(error.cantonErrorId).toBeUndefined();
  });

  it('takes the category and error id of the Canton error a wallet passed on, without changing the outcome', () => {
    const locked = cip103SubmitError(
      rpcError(
        -32003,
        'LOCAL_VERDICT_LOCKED_CONTRACTS(2,3a9c41f0): Rejected transaction is referring to locked contracts'
      ),
      'c'
    );
    expect(locked).toMatchObject({
      outcome: 'failed',
      category: 'contention',
      cantonErrorId: 'LOCAL_VERDICT_LOCKED_CONTRACTS',
    });
    // A Ledger JSON API error (JsCantonError) in `data`, under an -32603: still `unknown`, but with why.
    const fromData = Object.assign(rpcError(-32603, 'The ledger could not prepare the command.'), {
      data: { cause: { code: 'DAML_INTERPRETATION_ERROR', errorCategory: 9, cause: 'Assertion failed' } },
    });
    expect(cip103SubmitError(fromData, 'c')).toMatchObject({
      outcome: 'unknown',
      category: 'precondition',
      cantonErrorId: 'DAML_INTERPRETATION_ERROR',
    });
    expect(cip103SubmitError(rpcError(-32003, 'CONTRACT_NOT_FOUND(11,abc): gone'), 'c').category).toBe('not-found');
    expect(cip103SubmitError(rpcError(-32002, 'SUBMISSION_ALREADY_IN_FLIGHT(10,x): dup'), 'c').category).toBe(
      'duplicate'
    );
    // 4001 is the user's answer, whatever else the error says.
    expect(cip103SubmitError(rpcError(4001, 'CONTRACT_NOT_FOUND(11,abc): gone'), 'c').category).toBe('user-rejected');
    // An unknown category number keeps the id and falls back to the code.
    expect(cip103SubmitError(rpcError(-32003, 'NEW_ERROR(99,abc): ?'), 'c')).toMatchObject({
      category: 'ledger-rejected',
      cantonErrorId: 'NEW_ERROR',
    });
  });

  it.each([
    [-32003, 'DUPLICATE_COMMAND(10,3a9c41f0): already processed', undefined, 'DUPLICATE_COMMAND'],
    [-32003, 'SUBMISSION_ALREADY_IN_FLIGHT(2,3a9c41f0): in flight', undefined, 'SUBMISSION_ALREADY_IN_FLIGHT'],
    [-32003, 'rejected', { code: 'DUPLICATE_COMMAND', errorCategory: 10 }, 'DUPLICATE_COMMAND'],
    [-32000, 'rejected', { cause: { code: 'DUPLICATE_COMMAND', errorCategory: 10 } }, 'DUPLICATE_COMMAND'],
    [-32003, 'rejected', { code: 'DUPLICATE_COMMAND' }, 'DUPLICATE_COMMAND'],
    // A completion's bare message, as the wallet's message or in its data.
    [-32003, 'DUPLICATE_COMMAND', undefined, 'DUPLICATE_COMMAND'],
    [-32003, 'rejected', { status: { code: 6, message: 'DUPLICATE_COMMAND' } }, 'DUPLICATE_COMMAND'],
    // Another Canton error in the message does not hide it.
    [-32003, 'INTERNAL_ERROR(4,0): x', { code: 'DUPLICATE_COMMAND', errorCategory: 10 }, 'DUPLICATE_COMMAND'],
    [
      -32003,
      'x',
      [{ code: 'LOCAL_ERROR', errorCategory: 4 }, 'SUBMISSION_ALREADY_IN_FLIGHT'],
      'SUBMISSION_ALREADY_IN_FLIGHT',
    ],
    [
      -32000,
      'rejected',
      { cause: { code: 'SUBMISSION_ALREADY_IN_FLIGHT', errorCategory: 2 } },
      'SUBMISSION_ALREADY_IN_FLIGHT',
    ],
  ])('leaves the outcome of a deduplicated submission unknown: %i %s %j', (code, message, data, cantonErrorId) => {
    const error = cip103SubmitError(Object.assign(rpcError(code, message), { data }), 'c');
    expect(error).toMatchObject({ outcome: 'unknown', category: 'duplicate', code, commandId: 'c', cantonErrorId });
    expect(error.message).toContain('The ledger already has this submission');
    expect(error.message).toContain('do not resubmit blindly');
  });

  it("keeps other refusals of an existing resource certain, and the user's own refusal", () => {
    expect(cip103SubmitError(rpcError(-32003, 'DUPLICATE_CONTRACT_KEY(10,abc): key'), 'c')).toMatchObject({
      outcome: 'failed',
      category: 'duplicate',
    });
    expect(cip103SubmitError(rpcError(-32003, 'MY_DUPLICATE_COMMAND_COUNT(9,abc): no'), 'c').outcome).toBe('failed');
    expect(cip103SubmitError(rpcError(4001, 'DUPLICATE_COMMAND(10,abc): ?'), 'c').outcome).toBe('rejected-by-user');
  });

  it('reads at most 32 own keys, and a throwing property does not discard the rest', () => {
    let reads = 0;
    const lazy: Record<string, unknown> = {};
    for (let i = 0; i < 100; i += 1) {
      Object.defineProperty(lazy, `n${i}`, {
        enumerable: true,
        get: () => {
          reads += 1;
          return undefined;
        },
      });
    }
    reads = 0;
    expect(cantonErrorOf({ data: lazy })).toBeUndefined();
    expect(reads).toBe(32);
    const hostile: Record<string, unknown> = {
      boom: undefined,
      ok: { code: 'AFTER_GETTER', errorCategory: 8 },
    };
    Object.defineProperty(hostile, 'boom', {
      enumerable: true,
      get: () => {
        throw new Error('getter');
      },
    });
    expect(cantonErrorOf({ data: hostile })).toEqual({ id: 'AFTER_GETTER', category: 8 });
    // A throwing getter beyond key 32 is never read.
    const late: Record<string, unknown> = { first: { code: 'EARLY_ERROR', errorCategory: 5 } };
    for (let i = 0; i < 40; i += 1) late[`p${i}`] = null;
    Object.defineProperty(late, 'poison', {
      enumerable: true,
      get: () => {
        throw new Error('poison');
      },
    });
    expect(cantonErrorOf({ data: late })).toEqual({ id: 'EARLY_ERROR', category: 5 });
  });

  it('finds a Canton error within bounds, and never throws looking', () => {
    expect(cantonErrorOf({ message: 'x', data: 'INVALID_ARGUMENT(8,0): bad' })).toEqual({
      id: 'INVALID_ARGUMENT',
      category: 8,
    });
    expect(cantonErrorOf({ message: 'nothing here', data: { code: 'lowercase', errorCategory: 9 } })).toBeUndefined();
    expect(cantonErrorOf({ data: { code: 'NO_CATEGORY' } })).toBeUndefined();
    let deep: Record<string, unknown> = { code: 'TOO_DEEP', errorCategory: 9 };
    for (let i = 0; i < 10; i += 1) deep = { nested: deep };
    expect(cantonErrorOf({ data: deep })).toBeUndefined();
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(cantonErrorOf({ data: cyclic })).toBeUndefined();
    // Nothing unreadable hides a duplicate next to it.
    const throwing = (key: string): object =>
      Object.defineProperty({}, key, {
        enumerable: true,
        get: () => {
          throw new Error('unreadable');
        },
      });
    const unlistable = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error('unlistable');
        },
      }
    );
    const duplicate = { code: 'DUPLICATE_COMMAND', errorCategory: 10 };
    for (const unreadable of [throwing('code'), throwing('errorCategory'), throwing('other'), unlistable]) {
      expect(cantonErrorOf({ data: [unreadable, duplicate] })).toEqual({ id: 'DUPLICATE_COMMAND', category: 10 });
    }
    expect(cantonErrorOf(Object.assign(throwing('message'), { data: duplicate }))).toEqual({
      id: 'DUPLICATE_COMMAND',
      category: 10,
    });
    // Shared and cyclic objects are each expanded once, so 30 self-references cost no more than one.
    let reads = 0;
    const shared: Record<string, unknown> = { code: 'INTERNAL_ERROR', errorCategory: 4 };
    for (let i = 0; i < 30; i += 1) {
      Object.defineProperty(shared, `self${i}`, {
        enumerable: true,
        get: () => {
          reads += 1;
          return shared;
        },
      });
    }
    expect(cantonErrorOf({ data: shared })).toEqual({ id: 'INTERNAL_ERROR', category: 4 });
    expect(reads).toBe(30);
    const hostile = {
      get data(): unknown {
        throw new Error('trap');
      },
    };
    expect(cantonErrorOf(hostile)).toBeUndefined();
    expect(cantonErrorOf(undefined)).toBeUndefined();
  });

  it('marks a failed status as a ledger rejection', async () => {
    const provider = scriptedProvider({ prepareExecuteAndWait: () => ({ tx: { status: 'failed' } }) });
    const error = await cip103Wallet(provider, HOLDER)
      .submit(submission)
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ outcome: 'failed', category: 'ledger-rejected' });
  });

  it('reads codes only from integer code fields', () => {
    expect(cip103ErrorCode({ code: 4001 })).toBe(4001);
    expect(cip103ErrorCode({ code: '4001' })).toBeUndefined();
    expect(cip103ErrorCode({ code: 1.5 })).toBeUndefined();
    expect(cip103ErrorCode('4001')).toBeUndefined();
    expect(CIP103_ERROR_CODES.resourceUnavailable).toBe(-32002);
  });

  it.each([
    ['a failed tx', { tx: { status: 'failed', commandId: 'wallet-cmd' } }, 'failed', 'wallet-cmd'],
    ['no tx', {}, 'unknown', undefined],
    ['an executed tx without an update id', { tx: { status: 'executed', payload: {} } }, 'unknown', undefined],
  ])('maps %s', async (_label, answer, outcome, walletCommandId) => {
    const provider = scriptedProvider({ prepareExecuteAndWait: () => answer });
    const error = await cip103Wallet(provider, HOLDER)
      .submit(submission)
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ outcome, commandId: walletCommandId ?? submitted(provider).commandId });
  });
});

describe('newCommandId', () => {
  it('uses crypto.randomUUID when the runtime has it', () => {
    expect(newCommandId()).toMatch(UUID_V4);
    expect(newCommandId({ randomUUID: () => '00000000-0000-4000-8000-000000000000' })).toBe(
      '00000000-0000-4000-8000-000000000000'
    );
  });

  it('builds a version 4 UUID from getRandomValues outside secure contexts', () => {
    const fill =
      (byte: number) =>
      <T extends ArrayBufferView | null>(array: T): T => {
        if (array instanceof Uint8Array) array.fill(byte);
        return array;
      };
    expect(newCommandId({ getRandomValues: fill(0xff) })).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
    expect(newCommandId({ getRandomValues: fill(0x00) })).toBe('00000000-0000-4000-8000-000000000000');
  });

  it('throws without a Web Crypto API rather than send no command id', () => {
    expect(() => newCommandId({})).toThrow(TypeError);
  });
});

describe('networks', () => {
  it('names a DA network as a wallet reports it in networkId', () => {
    expect(cip103NetworkId('devnet')).toBe('canton:devnet');
    expect(cip103NetworkId('mainnet')).toBe('canton:mainnet');
    expect([isDaNetwork('devnet'), isDaNetwork('mainnet'), isDaNetwork('testnet'), isDaNetwork(undefined)]).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });

  it("refuses only the other DA network's id: any other or no id is accepted", () => {
    expect(reportsOtherNetwork('canton:mainnet', 'devnet')).toBe(true);
    expect(reportsOtherNetwork('canton:devnet', 'mainnet')).toBe(true);
    for (const id of ['canton:devnet', 'canton:main', 'canton:dev', 'mainnet', undefined]) {
      expect(reportsOtherNetwork(id, 'devnet')).toBe(false);
    }
  });
});
