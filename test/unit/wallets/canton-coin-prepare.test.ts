import { DA_REGISTRY_TEMPLATES } from '../../../src/da-registry/templates';
import { AMULET_TEMPLATES } from '../../../src/wallets/amulet/constants';
import type { ActiveContract, ExerciseCommand } from '../../../src/wallets/types';
import { createWallet, type WalletInternalOptions } from '../../../src/wallets/wallet';
import {
  acsFilter,
  AMULET_LOCK,
  amuletHolding,
  disclosed,
  DSO,
  fakeFetch,
  fakeProvider,
  HOLDER,
  HOLDING_V1_VIEW_KEY,
  NOW,
  OPERATOR,
  OTHER,
  RpcError,
  type FetchCall,
} from './helpers';

const CC = { admin: DSO, id: 'Amulet' } as const;
const SCAN = 'https://scan.example/api/scan';
const FACTORY = '00epar';
const VALIDATOR = 'validator::1220ab';
const EXTERNAL_PARTY_AMULET_RULES = 'Splice.ExternalPartyAmuletRules:ExternalPartyAmuletRules';
const CONTEXT = { 'amulet-rules': '00rules', 'external-party-config-state': '00epcs' };

interface ScanAnswers {
  readonly adminId?: string | null;
  readonly transferKind?: 'offer' | 'direct' | 'self';
  readonly factoryTemplate?: string;
}

const DA_TEMPLATE_IDS: readonly string[] = Object.values(DA_REGISTRY_TEMPLATES);

/** What a Splice-only participant does with a read that names a DA package. */
function refuseDaTemplates(resource: string, body: unknown): void {
  if (
    resource === '/v2/state/active-contracts' &&
    acsFilter(body).templateIds.some((id) => DA_TEMPLATE_IDS.includes(id))
  ) {
    throw new RpcError(
      -32603,
      'PACKAGE_NAMES_NOT_FOUND(11,abcd1234): The following package names do not match upgradable packages uploaded on this participant: [utility-registry-holding-v0].'
    );
  }
}

function setup(
  options: {
    readonly cantonCoin?: WalletInternalOptions['cantonCoin'];
    readonly scan?: ScanAnswers;
    /** A participant with Splice but none of DA's utility packages: any read naming a DA template is refused. */
    readonly spliceOnly?: boolean;
  } = {},
  extra: Record<string, ActiveContract[]> = {}
): { wallet: ReturnType<typeof createWallet>; calls: FetchCall[]; provider: ReturnType<typeof fakeProvider> } {
  const scan = options.scan ?? {};
  const { fetch, calls } = fakeFetch((call) => {
    if (call.url.endsWith('/api/utilities/v0/operator')) return { json: { partyId: OPERATOR } };
    if (!call.url.startsWith(SCAN)) return { status: 404, json: {} };
    if (call.url.endsWith('/registry/metadata/v1/info')) {
      return scan.adminId === null ? { status: 503, json: {} } : { json: { adminId: scan.adminId ?? DSO } };
    }
    if (call.url.endsWith('/registry/transfer-instruction/v1/transfer-factory')) {
      return {
        json: {
          factoryId: FACTORY,
          transferKind: scan.transferKind ?? 'offer',
          choiceContext: {
            choiceContextData: { values: CONTEXT },
            disclosedContracts: [
              disclosed(FACTORY, scan.factoryTemplate ?? EXTERNAL_PARTY_AMULET_RULES),
              disclosed('00epcs', 'Splice.ExternalPartyConfigState:ExternalPartyConfigState'),
            ],
          },
        },
      };
    }
    return { status: 404, json: {} };
  });
  const provider = fakeProvider(
    {
      [HOLDING_V1_VIEW_KEY]: [
        amuletHolding('00cc10', '10.0000000000'),
        amuletHolding('00cc2', '2.5000000000'),
        amuletHolding('00cclocked', '4.0000000000', { lock: AMULET_LOCK }),
        amuletHolding('00ccother', '99', { owner: OTHER }),
      ],
      ...extra,
    },
    options.spliceOnly === true ? { beforeLedgerApi: refuseDaTemplates } : {}
  );
  const wallet = createWallet({
    provider,
    partyId: HOLDER,
    network: 'devnet',
    registry: { fetch },
    now: () => NOW,
    cantonCoin: options.cantonCoin === false ? false : { fetch, registryUrl: SCAN, ...(options.cantonCoin ?? {}) },
  } as WalletInternalOptions);
  return { wallet, calls, provider };
}

const exercise = (command: unknown): ExerciseCommand['ExerciseCommand'] => (command as ExerciseCommand).ExerciseCommand;

describe('Canton Coin transfer', () => {
  it("prepares a CIP-56 transfer through Scan's ExternalPartyAmuletRules, from the party's unlocked Canton Coin", async () => {
    const { wallet, calls, provider } = setup();
    const submission = await wallet.prepare({
      type: 'transfer',
      request: { receiver: OTHER, instrumentId: CC, amount: '3', memo: 'rent' },
    });

    const factoryCall = calls.find((c) => c.url.endsWith('/transfer-factory'));
    expect(factoryCall?.url).toBe(`${SCAN}/registry/transfer-instruction/v1/transfer-factory`);
    const transfer = {
      sender: HOLDER,
      receiver: OTHER,
      amount: '3.0000000000',
      instrumentId: CC,
      // A minute in the past: Splice only requires it to be past.
      requestedAt: '2026-11-13T11:59:00.000Z',
      executeBefore: '2026-11-14T12:00:00.000Z',
      inputHoldingCids: ['00cc10'],
      meta: { values: { 'splice.lfdecentralizedtrust.org/reason': 'rent' } },
    };
    expect(factoryCall?.body).toEqual({
      choiceArguments: {
        expectedAdmin: DSO,
        transfer,
        extraArgs: { context: { values: {} }, meta: { values: {} } },
      },
      excludeDebugFields: true,
    });
    expect(submission.commands).toHaveLength(1);
    expect(exercise(submission.commands[0])).toEqual({
      templateId: '#splice-api-token-transfer-instruction-v1:Splice.Api.Token.TransferInstructionV1:TransferFactory',
      contractId: FACTORY,
      choice: 'TransferFactory_Transfer',
      choiceArgument: {
        expectedAdmin: DSO,
        transfer,
        extraArgs: { context: { values: CONTEXT }, meta: { values: {} } },
      },
    });
    expect(submission.disclosedContracts?.map((c) => c.contractId)).toEqual([FACTORY, '00epcs']);
    // Canton Coin never touches DA's Utilities API, and nothing is submitted.
    expect(calls.some((c) => c.url.includes('utilities'))).toBe(false);
    expect(provider.submissions).toEqual([]);
  });

  it('plans and submits a Canton Coin transfer like any other, and honours requirePreapproval', async () => {
    const direct = setup({ scan: { transferKind: 'direct' } });
    const plan = await direct.wallet.planTransfer({ receiver: OTHER, instrumentId: CC, amount: '1' });
    expect(plan.kind).toBe('direct');
    await expect(plan.submit()).resolves.toMatchObject({ kind: 'direct' });
    expect(direct.provider.submissions).toHaveLength(1);

    const offer = setup();
    await expect(
      offer.wallet.prepare({
        type: 'transfer',
        request: { receiver: OTHER, instrumentId: CC, amount: '1', requirePreapproval: true },
      })
    ).rejects.toMatchObject({ code: 'preapproval-required' });
  });

  it('refuses a factory that is not a disclosed ExternalPartyAmuletRules', async () => {
    const { wallet } = setup({ scan: { factoryTemplate: 'Utility.Registry.App.V0.Service.Transfer:TransferRule' } });
    await expect(
      wallet.prepare({ type: 'transfer', request: { receiver: OTHER, instrumentId: CC, amount: '1' } })
    ).rejects.toThrow(/unexpected template/);
  });

  it('spends only unlocked Canton Coin the party owns, up to its whole balance', async () => {
    const { wallet } = setup();
    // Splice charges no holding fee on a transfer's inputs, so the whole initialAmount is spendable.
    const all = await wallet.prepare({
      type: 'transfer',
      request: { receiver: OTHER, instrumentId: CC, amount: '12.5' },
    });
    expect(exercise(all.commands[0]).choiceArgument).toMatchObject({
      transfer: { amount: '12.5000000000', inputHoldingCids: ['00cc10', '00cc2'] },
    });
    await expect(
      wallet.prepare({ type: 'transfer', request: { receiver: OTHER, instrumentId: CC, amount: '13' } })
    ).rejects.toThrow(/Insufficient unlocked Amulet/);
  });

  it('fails closed while the DSO cannot be confirmed, and when the registry serves another DSO than the pin', async () => {
    const down = setup({ scan: { adminId: null } });
    await expect(
      down.wallet.prepare({ type: 'transfer', request: { receiver: OTHER, instrumentId: CC, amount: '1' } })
    ).rejects.toThrow(/could not confirm Canton Coin's DSO party/);
    expect(down.calls.some((c) => c.url.endsWith('/transfer-factory'))).toBe(false);

    const otherNetwork = setup({ cantonCoin: { dsoParty: DSO }, scan: { adminId: 'DSO::1220ffff' } });
    await expect(
      otherNetwork.wallet.prepare({ type: 'transfer', request: { receiver: OTHER, instrumentId: CC, amount: '1' } })
    ).rejects.toThrow(/not the pinned cantonCoin.dsoParty/);
    expect(otherNetwork.calls.some((c) => c.url.endsWith('/transfer-factory'))).toBe(false);
  });
});

describe('Canton Coin on a Splice-only participant', () => {
  it('prepares a transfer without DA holding or offer packages', async () => {
    const { wallet, provider } = setup({ spliceOnly: true });
    const submission = await wallet.prepare({
      type: 'transfer',
      request: { receiver: OTHER, instrumentId: CC, amount: '3' },
    });
    expect(exercise(submission.commands[0]).choice).toBe('TransferFactory_Transfer');
    expect(provider.reads.flat().some((id) => DA_TEMPLATE_IDS.includes(id))).toBe(false);
  });

  it('prepares a lock release reading only the Amulet transfer instruction and holdings', async () => {
    const expiredLock = { ...AMULET_LOCK, expiresAt: '2026-11-13T00:00:00Z' };
    const { wallet, provider } = setup(
      { spliceOnly: true },
      { [HOLDING_V1_VIEW_KEY]: [amuletHolding('00orphan', '1.5000000000', { lock: expiredLock })] }
    );
    await expect(wallet.prepare({ type: 'releaseExpiredLock', lockedHoldingCid: '00orphan' })).resolves.toMatchObject({
      commands: [{ ExerciseCommand: { contractId: '00orphan', choice: 'LockedAmulet_OwnerExpireLockV2' } }],
    });
    expect(provider.reads.flat().some((id) => DA_TEMPLATE_IDS.includes(id))).toBe(false);
  });

  it('reclaims an expired lock reading no DA template', async () => {
    const expiredLock = { ...AMULET_LOCK, expiresAt: '2026-11-13T00:00:00Z' };
    const { wallet, provider } = setup(
      { spliceOnly: true },
      { [HOLDING_V1_VIEW_KEY]: [amuletHolding('00orphan', '1.5000000000', { lock: expiredLock })] }
    );
    const result = await wallet.reclaimLockedTokens(CC);
    expect(result.released.map((lock) => lock.lockedHoldingCid)).toEqual(['00orphan']);
    expect(provider.reads.flat().some((id) => DA_TEMPLATE_IDS.includes(id))).toBe(false);
  });
});

describe('Canton Coin preapproval', () => {
  const preapproval = (cid: string, expiresAt: string, signatories = [HOLDER, VALIDATOR, DSO]): ActiveContract => ({
    contractId: cid,
    templateId: 'a0b1c2:Splice.AmuletRules:TransferPreapproval',
    packageName: 'splice-amulet',
    signatories,
    createArgument: {
      dso: DSO,
      receiver: HOLDER,
      provider: VALIDATOR,
      validFrom: '2026-11-01T00:00:00Z',
      lastRenewedAt: '2026-11-01T00:00:00Z',
      expiresAt,
    },
  });
  const proposal = (cid: string, expectedDso: string | null): ActiveContract => ({
    contractId: cid,
    templateId: 'b1c2d3:Splice.Wallet.TransferPreapproval:TransferPreapprovalProposal',
    packageName: 'splice-wallet',
    signatories: [HOLDER],
    createArgument: { receiver: HOLDER, provider: VALIDATOR, expectedDso },
  });

  it('requests a TransferPreapproval from the provider, naming the confirmed DSO', async () => {
    const { wallet, provider } = setup();
    const submission = await wallet.prepare({
      type: 'createTransferPreapproval',
      instrumentAdmin: DSO,
      provider: VALIDATOR,
    });
    expect(submission).toEqual({
      commands: [
        {
          CreateCommand: {
            templateId: AMULET_TEMPLATES.transferPreapprovalProposal,
            createArguments: { receiver: HOLDER, provider: VALIDATOR, expectedDso: DSO },
          },
        },
      ],
    });
    expect(provider.reads).toEqual([
      [AMULET_TEMPLATES.transferPreapproval, AMULET_TEMPLATES.transferPreapprovalProposal],
    ]);
  });

  it('refuses while a live preapproval or an open request exists, but not for an expired or forged one', async () => {
    const live = setup({}, { [AMULET_TEMPLATES.transferPreapproval]: [preapproval('00pre', '2027-11-01T00:00:00Z')] });
    await expect(
      live.wallet.createTransferPreapproval({ instrumentAdmin: DSO, provider: VALIDATOR })
    ).rejects.toMatchObject({ code: 'already-exists', message: expect.stringContaining('00pre') });

    const pending = setup({}, { [AMULET_TEMPLATES.transferPreapprovalProposal]: [proposal('00prop', DSO)] });
    await expect(
      pending.wallet.prepare({ type: 'createTransferPreapproval', instrumentAdmin: DSO, provider: VALIDATOR })
    ).rejects.toMatchObject({ code: 'already-exists', message: expect.stringContaining('00prop') });

    const stale = setup(
      {},
      {
        [AMULET_TEMPLATES.transferPreapproval]: [
          preapproval('00expired', '2026-11-01T00:00:00Z'),
          preapproval('00forged', '2027-11-01T00:00:00Z', [HOLDER]),
        ],
      }
    );
    await expect(
      stale.wallet.prepare({ type: 'createTransferPreapproval', instrumentAdmin: DSO, provider: VALIDATOR })
    ).resolves.toMatchObject({ commands: [expect.anything()] });
  });

  it('refuses a provider for any other admin or instrument, and without a confirmed DSO', async () => {
    const { wallet } = setup();
    await expect(
      wallet.prepare({ type: 'createTransferPreapproval', instrumentAdmin: OTHER, provider: VALIDATOR })
    ).rejects.toMatchObject({ code: 'invalid-input', message: expect.stringMatching(/is not Canton Coin's DSO/) });
    await expect(
      wallet.prepare({
        type: 'createTransferPreapproval',
        instrumentAdmin: DSO,
        instrumentIds: ['XMPL'],
        provider: VALIDATOR,
      })
    ).rejects.toMatchObject({ code: 'invalid-input' });
    await expect(
      wallet.prepare({ type: 'createTransferPreapproval', instrumentAdmin: DSO, provider: ' ' })
    ).rejects.toMatchObject({ code: 'invalid-input' });

    const down = setup({ scan: { adminId: null } });
    await expect(
      down.wallet.prepare({ type: 'createTransferPreapproval', instrumentAdmin: DSO, provider: VALIDATOR })
    ).rejects.toThrow(/could not confirm Canton Coin's DSO party/);
  });

  it('points a DA preapproval for the DSO at provider', async () => {
    const { wallet } = setup({ cantonCoin: { dsoParty: DSO } });
    await expect(wallet.prepare({ type: 'createTransferPreapproval', instrumentAdmin: DSO })).rejects.toThrow(
      /Pass provider/
    );
  });
});

describe('Canton Coin lock release', () => {
  const offer = (cid: string, lockedAmulet: string): ActiveContract => ({
    contractId: cid,
    templateId: 'a0b1c2:Splice.AmuletTransferInstruction:AmuletTransferInstruction',
    packageName: 'splice-amulet',
    signatories: [DSO, HOLDER],
    createArgument: {
      lockedAmulet,
      transfer: {
        sender: HOLDER,
        receiver: OTHER,
        amount: '1.0000000000',
        instrumentId: CC,
        requestedAt: '2026-11-12T00:00:00Z',
        executeBefore: '2026-11-13T00:00:00Z',
        inputHoldingCids: [],
        meta: { values: {} },
      },
    },
  });
  const expiredLock = { ...AMULET_LOCK, expiresAt: '2026-11-13T00:00:00Z' };
  const holdings = (extra: ActiveContract[]): Record<string, ActiveContract[]> => ({
    [HOLDING_V1_VIEW_KEY]: [amuletHolding('00cc10', '10'), ...extra],
  });

  it("releases the party's own expired lock as its owner", async () => {
    const { wallet, provider } = setup(
      {},
      holdings([amuletHolding('00orphan', '1.5000000000', { lock: expiredLock })])
    );
    await expect(wallet.prepare({ type: 'releaseExpiredLock', lockedHoldingCid: '00orphan' })).resolves.toEqual({
      commands: [
        {
          ExerciseCommand: {
            templateId: AMULET_TEMPLATES.lockedAmulet,
            contractId: '00orphan',
            choice: 'LockedAmulet_OwnerExpireLockV2',
            choiceArgument: {},
          },
        },
      ],
    });
    expect(provider.submissions).toEqual([]);
  });

  it('refuses a live lock, a lock an active offer names, and anything not the party own locked Canton Coin', async () => {
    const { wallet } = setup(
      {},
      {
        ...holdings([
          amuletHolding('00live', '1', { lock: AMULET_LOCK }),
          amuletHolding('00offered', '1', { lock: expiredLock }),
          amuletHolding('00theirs', '1', { owner: OTHER, lock: expiredLock }),
        ]),
        [AMULET_TEMPLATES.transferInstruction]: [offer('00offer', '00offered')],
      }
    );
    await expect(wallet.prepare({ type: 'releaseExpiredLock', lockedHoldingCid: '00live' })).rejects.toMatchObject({
      code: 'invalid-input',
      message: expect.stringContaining('has not expired (it expires at 2026-11-14T00:00:00Z)'),
    });
    await expect(wallet.prepare({ type: 'releaseExpiredLock', lockedHoldingCid: '00offered' })).rejects.toMatchObject({
      code: 'invalid-input',
      message: expect.stringContaining('withdraw the offer'),
    });
    for (const cid of ['00theirs', '00cc10', '00missing']) {
      await expect(wallet.prepare({ type: 'releaseExpiredLock', lockedHoldingCid: cid })).rejects.toMatchObject({
        code: 'not-found',
      });
    }
  });

  it('fails closed while the DSO cannot be confirmed, and with Canton Coin off', async () => {
    const down = setup({ scan: { adminId: null } }, holdings([amuletHolding('00orphan', '1', { lock: expiredLock })]));
    await expect(down.wallet.prepare({ type: 'releaseExpiredLock', lockedHoldingCid: '00orphan' })).rejects.toThrow(
      /could not confirm Canton Coin's DSO party/
    );
    const off = setup({ cantonCoin: false });
    await expect(
      off.wallet.prepare({ type: 'releaseExpiredLock', lockedHoldingCid: '00orphan' })
    ).rejects.toMatchObject({ code: 'invalid-input' });
  });
});
