import { DA_REGISTRY_TEMPLATES } from '../../../src/da-registry/templates';
/**
 * Token-standard registries given by URL and admin party: holdings, V1/V2 transfer instructions (mint offers included)
 * and the raw views of the extra interfaces a registry names, with the registry's admin pinned and checked
 * fail-closed.
 */
import { transferInstructionCommand, transferInstructionV2Command } from '../../../src/wallets/commands';
import { parseTokenStandardTransferOffer, partyMayAct } from '../../../src/wallets/contracts';
import { RegistryResponseError, WalletError } from '../../../src/wallets/errors';
import { parseHolding, type ConfiguredRegistries } from '../../../src/wallets/holdings';
import type { JsonObject } from '../../../src/wallets/json';
import {
  createTokenRegistries,
  createTokenRegistry,
  type TokenRegistryOptions,
} from '../../../src/wallets/token-registry';
import { walletTokens } from '../../../src/wallets/tokens';
import type { ActiveContract, InterfaceView } from '../../../src/wallets/types';
import { createWallet, type Wallet, type WalletInternalOptions } from '../../../src/wallets/wallet';
import {
  acsFilter,
  daHolding,
  fakeFetch,
  fakeProvider,
  HOLDER,
  NOW,
  OPERATOR,
  OTHER,
  RpcError,
  type FakeProvider,
  type FetchCall,
} from './helpers';

const TA = 'registry::1220ab';
const ISSUER = 'issuer::1220ac';
const SYSOP = 'sysop::1220ad';
const REGISTRY_URL = 'https://registry.example/api/token-standard';
const INSTRUMENT_TEXT = 'EXAMPLE-1';
const TOKEN = { admin: TA, id: INSTRUMENT_TEXT } as const;
const STUB = 'cip-112_no-owner::1220000000000000000000000000000000000000000000000000000000000000abcd';

const HOLDING_V2 = 'aa01:Splice.Api.Token.HoldingV2:Holding';
const HOLDING_V1 = 'aa02:Splice.Api.Token.HoldingV1:Holding';
/** A made-up, non-standard interface a profile library outside the SDK would define, as the ledger reports it. */
const PROFILE = 'bb01:Example.Profile.V1:Profile';
/** The same interface as a registry names it in `extraInterfaceIds`. */
const PROFILE_ID = '#example-profile-v1:Example.Profile.V1:Profile';
const PROFILE_VIEW: JsonObject = { kind: 'example', label: 'Example 1', tags: ['a', 'b'] };
const TI_V2 = 'aa05:Splice.Api.Token.TransferInstructionV2:TransferInstruction';
const TI_V1 = 'aa06:Splice.Api.Token.TransferInstructionV1:TransferInstruction';

const KEY = {
  holdingV2: '#splice-api-token-holding-v2:Splice.Api.Token.HoldingV2:Holding+view',
  holdingV1: '#splice-api-token-holding-v1:Splice.Api.Token.HoldingV1:Holding+view',
  profile: `${PROFILE_ID}+view`,
  tiV2: '#splice-api-token-transfer-instruction-v2:Splice.Api.Token.TransferInstructionV2:TransferInstruction+view',
  tiV1: '#splice-api-token-transfer-instruction-v1:Splice.Api.Token.TransferInstructionV1:TransferInstruction+view',
} as const;

const META = { 'example.com/label': 'Example 1' };

const basic = (owner: string): JsonObject => ({ owner, provider: null, id: '' });
const MINT_ACCOUNT: JsonObject = { owner: null, provider: null, id: 'cip-112/mint' };
const view = (interfaceId: string, viewValue: JsonObject | null, viewStatusCode = 0): InterfaceView => ({
  interfaceId,
  viewStatusCode,
  viewValue,
});

/**
 * A holding of the example registry as an interface-filtered read returns it: HoldingV2, HoldingV1 and (unless
 * `profile: false`) the made-up extra interface's view. The fake ledger returns only the views a read asks for.
 */
function exampleHolding(
  contractId: string,
  options: {
    signatories?: readonly string[];
    owner?: string;
    admin?: string;
    packageName?: string;
    meta?: Record<string, string>;
    profile?: false;
  } = {}
): ActiveContract {
  const owner = options.owner ?? HOLDER;
  const admin = options.admin ?? TA;
  const instrumentId = { admin, id: INSTRUMENT_TEXT };
  return {
    contractId,
    templateId: 'cc01:Example.Token:Holding',
    packageName: options.packageName ?? 'example-token-v01',
    signatories: options.signatories ?? [ISSUER, SYSOP, admin],
    createArgument: null,
    synchronizerId: 'global-domain::1220ee',
    interfaceViews: [
      view(HOLDING_V2, {
        account: basic(owner),
        instrumentId,
        amount: '1.0000000000',
        lock: null,
        meta: { values: options.meta ?? META },
      }),
      view(HOLDING_V1, { owner, instrumentId, amount: '1.0000000000', lock: null, meta: { values: META } }),
      ...(options.profile === false ? [] : [view(PROFILE, PROFILE_VIEW)]),
    ],
  };
}

/**
 * A mint offer of the example token implementing V2 and V1 TransferInstruction (V1 only with `v2: false`) and the extra
 * interface, signed by the issuer and the admin.
 */
function mintOffer(
  contractId: string,
  options: {
    signatories?: readonly string[];
    v1?: boolean;
    v2?: boolean;
    receiver?: string;
    admin?: string;
    /** A regular (non-mint) offer from this party's basic account instead of a mint offer. */
    sender?: string;
    /** The V1 view's `status`. Default: pending the receiver's acceptance. */
    v1Status?: JsonObject;
  } = {}
): ActiveContract {
  const receiver = options.receiver ?? HOLDER;
  const admin = options.admin ?? TA;
  const { sender } = options;
  const instrumentId = { admin, id: INSTRUMENT_TEXT };
  const transfer = {
    amount: '1.0000000000',
    instrumentId,
    requestedAt: '2026-11-13T00:00:00Z',
    executeBefore: '2026-11-20T00:00:00Z',
    inputHoldingCids: [],
  };
  return {
    contractId,
    templateId: 'cc01:Example.Token:Offer',
    packageName: 'example-token-v01',
    signatories: options.signatories ?? [ISSUER, SYSOP, admin],
    createArgument: null,
    interfaceViews: [
      ...(options.v2 === false
        ? []
        : [
            view(TI_V2, {
              originalInstructionCid: null,
              transfer: {
                ...transfer,
                sender: sender === undefined ? MINT_ACCOUNT : basic(sender),
                receiver: basic(receiver),
                meta: { values: { 'splice.lfdecentralizedtrust.org/reason': 'Issued' } },
              },
              expiresAt: '2026-11-20T00:00:00Z',
              availableActions: [
                [{ tag: 'TIA_Accept', value: {} }, [[receiver]]],
                [{ tag: 'TIA_Reject', value: {} }, [[receiver]]],
                [{ tag: 'TIA_Withdraw', value: {} }, [[sender ?? admin]]],
              ],
              meta: { values: {} },
            }),
          ]),
      ...(options.v1 === false
        ? []
        : [
            view(TI_V1, {
              originalInstructionCid: null,
              transfer: {
                ...transfer,
                sender: sender ?? STUB,
                receiver,
                meta: {
                  values:
                    sender === undefined
                      ? { 'cip-112/sender.id': 'cip-112/mint', 'splice.lfdecentralizedtrust.org/reason': 'Issued' }
                      : { 'splice.lfdecentralizedtrust.org/reason': 'Issued' },
                },
              },
              status: options.v1Status ?? { tag: 'TransferPendingReceiverAcceptance', value: {} },
              meta: { values: {} },
            }),
          ]),
      view(PROFILE, PROFILE_VIEW),
    ],
  };
}

const configured = (registries: Record<string, (contract: ActiveContract) => boolean>): ConfiguredRegistries => ({
  trusts: (admin, contract) => registries[admin]?.(contract) === true,
});

describe('createTokenRegistry', () => {
  const infoOk = (call: FetchCall): { json: unknown } =>
    call.url.endsWith('/registry/metadata/v1/info')
      ? { json: { adminId: TA, supportedApis: { 'splice-api-token-metadata-v1': 1 } } }
      : call.url.includes('/metadata/v1/instruments/')
        ? {
            json: {
              id: INSTRUMENT_TEXT,
              name: 'Example',
              symbol: 'EXA',
              decimals: 0,
              supportedApis: { 'splice-api-token-holding-v2': 0 },
            },
          }
        : { json: { choiceContextData: { values: {} }, disclosedContracts: [] } };

  it('validates its options', () => {
    expect(() => createTokenRegistry({ url: '', adminParty: TA })).toThrow('url');
    expect(() => createTokenRegistry({ url: REGISTRY_URL, adminParty: '' })).toThrow('adminParty');
    expect(() => createTokenRegistry({ url: REGISTRY_URL, adminParty: TA, timeoutMs: 0 })).toThrow('timeoutMs');
    expect(() => createTokenRegistry({ url: REGISTRY_URL, adminParty: TA, trustedTemplates: ['pkg:M:E'] })).toThrow(
      'package-name'
    );
    expect(() =>
      createTokenRegistries([
        { url: REGISTRY_URL, adminParty: TA },
        { url: `${REGISTRY_URL}/other`, adminParty: TA },
      ])
    ).toThrow('twice');
    expect(createTokenRegistries(undefined).size).toBe(0);
    expect(() => createTokenRegistry({ url: REGISTRY_URL, adminParty: TA, interfaces: [] })).toThrow('interfaces');
    expect(() =>
      createTokenRegistry({
        url: REGISTRY_URL,
        adminParty: TA,
        interfaces: ['holding-v3' as unknown as 'holding-v2'],
      })
    ).toThrow('interfaces');
    expect(createTokenRegistry({ url: REGISTRY_URL, adminParty: TA }).interfaces).toEqual([
      'holding-v2',
      'holding-v1',
      'transfer-instruction-v2',
      'transfer-instruction-v1',
    ]);
  });

  it('validates the extra interface ids, keeps each once, and names none by default', () => {
    const extra = (ids: readonly unknown[]): unknown =>
      createTokenRegistry({ url: REGISTRY_URL, adminParty: TA, extraInterfaceIds: ids as string[] }).extraInterfaceIds;
    expect(createTokenRegistry({ url: REGISTRY_URL, adminParty: TA }).extraInterfaceIds).toEqual([]);
    const packageIdForm = `${'ab'.repeat(32)}:Example.Profile.V1:Profile`;
    expect(extra([PROFILE_ID, PROFILE_ID])).toEqual([PROFILE_ID]);
    expect(extra([packageIdForm])).toEqual([packageIdForm]);
    // A view is matched by `Module:Entity` (the ledger reports it by package id), so two ids that share one, from two
    // packages or two forms of one, cannot be told apart and are refused.
    expect(() => extra([PROFILE_ID, packageIdForm])).toThrow('Example.Profile.V1:Profile');
    expect(() => extra([PROFILE_ID, '#example-profile-v2:Example.Profile.V1:Profile'])).toThrow('Module:Entity');
    for (const invalid of ['Example.Profile.V1:Profile', 'pkg:Example.Profile.V1:Profile', '#pkg:Module', '', 7]) {
      expect(() => extra([invalid])).toThrow('full interface ids');
    }
    expect(() =>
      createTokenRegistry({
        url: REGISTRY_URL,
        adminParty: TA,
        extraInterfaceIds: 'not a list' as unknown as string[],
      })
    ).toThrow('extraInterfaceIds');
    // A standard interface is named in `interfaces`, never as an extra one.
    expect(() => extra(['#splice-api-token-holding-v2:Splice.Api.Token.HoldingV2:Holding'])).toThrow(
      'token-standard interface'
    );
  });

  it('refuses two registries whose extra interface ids share a Module:Entity from different packages', () => {
    const registry = (adminParty: string, id: string): TokenRegistryOptions => ({
      url: REGISTRY_URL,
      adminParty,
      extraInterfaceIds: [id],
    });
    // The same id from two registries is one interface, read once.
    expect(createTokenRegistries([registry(TA, PROFILE_ID), registry(ISSUER, PROFILE_ID)]).size).toBe(2);
    expect(() =>
      createTokenRegistries([
        registry(TA, PROFILE_ID),
        registry(ISSUER, '#example-profile-v2:Example.Profile.V1:Profile'),
      ])
    ).toThrow('Module:Entity');
  });

  it('asks the V1 and V2 choice-context paths once the adminId matches the pinned admin', async () => {
    const { fetch, calls } = fakeFetch(infoOk);
    const registry = createTokenRegistry({ url: `${REGISTRY_URL}/`, adminParty: TA, fetch });
    await registry.transferInstructionContext('00offer', 'accept', 'v2');
    await registry.transferInstructionContext('00offer', 'reject', 'v1');
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${REGISTRY_URL}/registry/metadata/v1/info`,
      `POST ${REGISTRY_URL}/registry/transfer-instruction/v2/00offer/choice-contexts/accept`,
      `POST ${REGISTRY_URL}/registry/transfer-instruction/v1/00offer/choice-contexts/reject`,
    ]);
    expect(calls[1]?.body).toEqual({ excludeDebugFields: true });
  });

  it('fails closed when the registry serves another admin, none, or does not answer', async () => {
    // Each registry answers the choice context too, so only the admin check can keep the wallet from asking for it.
    const answering = (info: { status?: number; json?: unknown; text?: string }): ReturnType<typeof fakeFetch> =>
      fakeFetch((call) =>
        call.url.endsWith('/registry/metadata/v1/info')
          ? info
          : { json: { choiceContextData: { values: {} }, disclosedContracts: [] } }
      );
    const onlyInfo = (calls: readonly FetchCall[]): void => {
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.map((call) => call.url)).toEqual(calls.map(() => `${REGISTRY_URL}/registry/metadata/v1/info`));
    };
    const otherFetch = answering({ json: { adminId: OTHER } });
    const other = createTokenRegistry({ url: REGISTRY_URL, adminParty: TA, fetch: otherFetch.fetch });
    await expect(other.transferInstructionContext('00offer', 'accept', 'v2')).rejects.toThrow(
      `serves the admin party ${OTHER}`
    );
    onlyInfo(otherFetch.calls);
    const noneFetch = answering({ json: {} });
    const none = createTokenRegistry({ url: REGISTRY_URL, adminParty: TA, fetch: noneFetch.fetch });
    await expect(none.transferInstructionContext('00offer', 'accept', 'v2')).rejects.toBeInstanceOf(
      RegistryResponseError
    );
    onlyInfo(noneFetch.calls);
    const down = answering({ status: 503, text: 'down' });
    const failing = createTokenRegistry({ url: REGISTRY_URL, adminParty: TA, fetch: down.fetch });
    await expect(failing.transferInstructionContext('00offer', 'accept', 'v2')).rejects.toThrow(
      'could not be confirmed'
    );
    onlyInfo(down.calls);
  });

  it('looks an instrument up by id, and ignores it when the registry is not confirmed', async () => {
    const { fetch, calls } = fakeFetch(infoOk);
    const registry = createTokenRegistry({ url: REGISTRY_URL, adminParty: TA, fetch });
    await expect(registry.instrument(TOKEN)).resolves.toEqual({
      id: INSTRUMENT_TEXT,
      name: 'Example',
      symbol: 'EXA',
      decimals: 0,
      supportedApis: { 'splice-api-token-holding-v2': 0 },
    });
    expect(calls.map((call) => call.url)).toContain(
      `${REGISTRY_URL}/registry/metadata/v1/instruments/${encodeURIComponent(INSTRUMENT_TEXT)}`
    );
    // Another admin's instrument is never asked for.
    await expect(registry.instrument({ admin: OTHER, id: 'X' })).resolves.toBeUndefined();
    const mismatched = createTokenRegistry({
      url: REGISTRY_URL,
      adminParty: TA,
      fetch: fakeFetch((call) => (call.url.endsWith('/info') ? { json: { adminId: OTHER } } : infoOk(call))).fetch,
    });
    await expect(mismatched.instrument(TOKEN)).resolves.toBeUndefined();
  });

  it('trusts a contract only when the admin and the required signatories signed it, of a trusted template', () => {
    const registry = createTokenRegistry({ url: REGISTRY_URL, adminParty: TA, requiredSignatories: [ISSUER] });
    expect(registry.trusts(exampleHolding('00c'))).toBe(true);
    expect(registry.trusts(exampleHolding('00c', { signatories: [TA, SYSOP] }))).toBe(false);
    expect(registry.trusts(exampleHolding('00c', { signatories: [ISSUER, SYSOP] }))).toBe(false);
    const narrowed = createTokenRegistry({
      url: REGISTRY_URL,
      adminParty: TA,
      trustedTemplates: ['#example-token-v01:Example.Token:Holding'],
    });
    expect(narrowed.trusts(exampleHolding('00c'))).toBe(true);
    expect(narrowed.trusts(exampleHolding('00c', { packageName: 'look-alike' }))).toBe(false);
  });
});

describe('parseHolding: configured token-standard registries', () => {
  const trust = configured({ [TA]: (contract) => contract.signatories.includes(TA) });

  it('reads a holding through its HoldingV2 view, without the owner signing, and no extra view', () => {
    expect(parseHolding(exampleHolding('00c'), trust)).toEqual({
      contractId: '00c',
      owner: HOLDER,
      instrumentId: TOKEN,
      amount: '1.0000000000',
      locked: false,
      synchronizerId: 'global-domain::1220ee',
      source: 'token-standard',
      meta: META,
      account: { owner: HOLDER, provider: null, id: '' },
    });
  });

  it('trusts no template without a configured registry, and no registry that did not sign', () => {
    expect(parseHolding(exampleHolding('00c'))).toBeNull();
    expect(parseHolding(exampleHolding('00c', { admin: OTHER, signatories: [OTHER] }), trust)).toBeNull();
    expect(parseHolding(exampleHolding('00c', { signatories: [ISSUER, SYSOP] }), trust)).toBeNull();
  });

  it('falls back to the HoldingV1 view, and refuses a special account', () => {
    const v1Only: ActiveContract = {
      ...exampleHolding('00v1'),
      interfaceViews: (exampleHolding('00v1').interfaceViews ?? []).filter((entry) => entry.interfaceId === HOLDING_V1),
    };
    expect(parseHolding(v1Only, trust)).toMatchObject({ owner: HOLDER, source: 'token-standard' });
    const special: ActiveContract = {
      ...exampleHolding('00s'),
      interfaceViews: [
        view(HOLDING_V2, {
          account: MINT_ACCOUNT,
          instrumentId: TOKEN,
          amount: '1.0',
          lock: null,
          meta: { values: {} },
        }),
      ],
    };
    expect(parseHolding(special, trust)).toBeNull();
  });
});

describe('parseTokenStandardTransferOffer', () => {
  it('reads a mint offer through its V2 view as an incoming offer from the admin, to be answered through V1', () => {
    const offer = parseTokenStandardTransferOffer(mintOffer('00m'));
    expect(offer).toMatchObject({
      registry: 'token-standard',
      standard: 'v1',
      standards: ['v1', 'v2'],
      mint: true,
      sender: TA,
      receiver: HOLDER,
      operator: TA,
      provider: TA,
      instrumentId: TOKEN,
      memo: 'Issued',
      senderAccount: MINT_ACCOUNT,
      availableActions: { accept: [[HOLDER]], reject: [[HOLDER]], withdraw: [[TA]] },
    });
    expect(offer && partyMayAct(offer, 'accept', HOLDER)).toBe(true);
    expect(offer && partyMayAct(offer, 'withdraw', HOLDER)).toBe(false);
    expect(offer && partyMayAct(offer, 'withdraw', TA)).toBe(true);
  });

  it('reads the V1 view when there is no V2 one, the stub sender as the mint account', () => {
    const offer = parseTokenStandardTransferOffer(mintOffer('00m1', { v2: false }));
    expect(offer).toMatchObject({ standard: 'v1', standards: ['v1'], mint: true, sender: TA, receiver: HOLDER });
    expect(offer?.availableActions).toBeUndefined();
    expect(offer && partyMayAct(offer, 'accept', OTHER)).toBe(true);
  });

  it('falls back to the V1 view when the V2 view does not read, as holdings do', () => {
    const contract = mintOffer('00mv');
    const broken: ActiveContract = {
      ...contract,
      interfaceViews: (contract.interfaceViews ?? []).map((v) =>
        v.interfaceId === TI_V2 ? view(TI_V2, { transfer: 'not a transfer' }) : v
      ),
    };
    const offer = parseTokenStandardTransferOffer(broken);
    expect(offer).toMatchObject({ standard: 'v1', standards: ['v1'], mint: true, sender: TA, receiver: HOLDER });
    expect(offer?.availableActions).toBeUndefined();
  });

  it('reads a V2 view without its required availableActions as malformed, and falls back to V1', () => {
    const contract = mintOffer('00mna');
    const withoutActions: ActiveContract = {
      ...contract,
      interfaceViews: (contract.interfaceViews ?? []).map((entry) => {
        if (entry.interfaceId !== TI_V2 || entry.viewValue === null) return entry;
        const { availableActions: _dropped, ...rest } = entry.viewValue as Record<string, unknown>;
        return view(TI_V2, rest as JsonObject);
      }),
    };
    const offer = parseTokenStandardTransferOffer(withoutActions);
    expect(offer).toMatchObject({ standard: 'v1', standards: ['v1'], receiver: HOLDER });
    expect(offer?.availableActions).toBeUndefined();
    expect(offer && partyMayAct(offer, 'accept', HOLDER)).toBe(true);
  });

  it('keeps the V1 status: an instruction in an internal workflow can only be withdrawn', () => {
    const pending = parseTokenStandardTransferOffer(mintOffer('00p', { v2: false }));
    expect(pending?.v1Status).toBe('pending-receiver-acceptance');
    const internal = parseTokenStandardTransferOffer(
      mintOffer('00w', {
        v2: false,
        sender: OTHER,
        v1Status: { tag: 'TransferPendingInternalWorkflow', value: { pendingActions: [] } },
      })
    );
    expect(internal).toMatchObject({ v1Status: 'pending-internal-workflow', sender: OTHER, receiver: HOLDER });
    expect(internal && partyMayAct(internal, 'accept', HOLDER)).toBe(false);
    expect(internal && partyMayAct(internal, 'reject', HOLDER)).toBe(false);
    expect(internal && partyMayAct(internal, 'withdraw', OTHER)).toBe(true);
    // A status the standard does not define is not read as either.
    const unknown = parseTokenStandardTransferOffer(
      mintOffer('00u', { v2: false, v1Status: { tag: 'SomethingElse', value: {} } })
    );
    expect(unknown).toBeNull();
    // With a V2 view, its availableActions decide; the V1 status is still reported.
    expect(parseTokenStandardTransferOffer(mintOffer('00b'))?.v1Status).toBe('pending-receiver-acceptance');
  });

  it('reads a regular V2 transfer, and refuses a burn or another special sender', () => {
    const regular = mintOffer('00t');
    const v2View = regular.interfaceViews?.[0]?.viewValue as Record<string, unknown>;
    const transfer = v2View['transfer'] as Record<string, unknown>;
    const withSender = (sender: JsonObject, receiver: JsonObject = basic(HOLDER)): ActiveContract => ({
      ...regular,
      interfaceViews: [view(TI_V2, { ...v2View, transfer: { ...transfer, sender, receiver } })],
    });
    expect(parseTokenStandardTransferOffer(withSender(basic(OTHER)))).toMatchObject({
      sender: OTHER,
      standard: 'v2',
      standards: ['v2'],
    });
    expect(parseTokenStandardTransferOffer(mintOffer('00v2', { v1: false }))).toMatchObject({
      mint: true,
      standard: 'v2',
      standards: ['v2'],
    });
    expect(parseTokenStandardTransferOffer(withSender(basic(OTHER)))?.mint).toBeUndefined();
    expect(parseTokenStandardTransferOffer(withSender({ owner: null, provider: null, id: 'x' }))).toBeNull();
    expect(
      parseTokenStandardTransferOffer(withSender(basic(HOLDER), { owner: null, provider: null, id: 'cip-112/burn' }))
    ).toBeNull();
  });

  it('builds the V2 choice with the acting party as the only actor', () => {
    expect(transferInstructionV2Command('00m', 'accept', HOLDER, { values: { k: 'v' } })).toEqual({
      ExerciseCommand: {
        templateId:
          '#splice-api-token-transfer-instruction-v2:Splice.Api.Token.TransferInstructionV2:TransferInstruction',
        contractId: '00m',
        choice: 'TransferInstruction_Accept',
        choiceArgument: {
          actors: [HOLDER],
          extraArgs: { context: { values: { k: 'v' } }, meta: { values: {} } },
        },
      },
    });
  });
});

describe('createWallet with token-standard registries', () => {
  const lookalike = exampleHolding('00fake', { signatories: [OTHER] });
  const unconfigured = exampleHolding('00elsewhere', { admin: OTHER, signatories: [OTHER] });

  function setup(
    options: {
      contracts?: readonly ActiveContract[];
      daHoldings?: ActiveContract[];
      adminId?: string;
      party?: string;
      interfaces?: TokenRegistryOptions['interfaces'];
      extraInterfaceIds?: TokenRegistryOptions['extraInterfaceIds'];
      /** Further registries beside the example one. */
      registries?: readonly TokenRegistryOptions[];
      beforeLedgerApi?: (resource: string, body: unknown) => void;
    } = {}
  ): { wallet: Wallet; provider: FakeProvider; registryCalls: FetchCall[] } {
    const contracts = options.contracts ?? [exampleHolding('00c'), mintOffer('00m'), lookalike, unconfigured];
    const byKey = (interfaceId: string): ActiveContract[] =>
      contracts.filter((contract) => contract.interfaceViews?.some((entry) => entry.interfaceId === interfaceId));
    const provider = fakeProvider(
      {
        [KEY.holdingV2]: byKey(HOLDING_V2),
        [KEY.holdingV1]: byKey(HOLDING_V1),
        [KEY.profile]: byKey(PROFILE),
        [KEY.tiV2]: byKey(TI_V2),
        [KEY.tiV1]: byKey(TI_V1),
        [DA_REGISTRY_TEMPLATES.holding]: options.daHoldings ?? [],
      },
      {
        party: options.party ?? HOLDER,
        ...(options.beforeLedgerApi !== undefined && { beforeLedgerApi: options.beforeLedgerApi }),
      }
    );
    const da = fakeFetch((call) =>
      call.url.endsWith('/api/utilities/v0/operator') ? { json: { partyId: OPERATOR } } : { status: 404, text: '' }
    );
    const registry = fakeFetch((call) => {
      if (call.url.endsWith('/registry/metadata/v1/info')) return { json: { adminId: options.adminId ?? TA } };
      if (call.url.includes('/registry/metadata/v1/instruments/')) {
        return {
          json: { id: INSTRUMENT_TEXT, name: 'Example', symbol: 'EXA', decimals: 0, supportedApis: {} },
        };
      }
      return { json: { choiceContextData: { values: {} }, disclosedContracts: [] } };
    });
    const walletOptions: WalletInternalOptions = {
      provider,
      partyId: options.party ?? HOLDER,
      network: 'devnet',
      registry: { fetch: da.fetch },
      cantonCoin: false,
      registries: [
        {
          url: REGISTRY_URL,
          adminParty: TA,
          name: 'The example registry',
          requiredSignatories: [ISSUER],
          fetch: registry.fetch,
          ...(options.interfaces !== undefined && { interfaces: options.interfaces }),
          ...(options.extraInterfaceIds !== undefined && { extraInterfaceIds: options.extraInterfaceIds }),
        },
        ...(options.registries ?? []),
      ],
      now: () => NOW,
      readRetry: { sleep: async () => undefined },
    };
    return { wallet: createWallet(walletOptions), provider, registryCalls: registry.calls };
  }

  it('lists the configured registry holdings and mint offers, and nothing it did not sign', async () => {
    const { wallet, provider } = setup();
    const state = await wallet.loadState();
    expect(provider.reads[0]).toEqual(expect.arrayContaining([KEY.holdingV2, KEY.holdingV1, KEY.tiV2, KEY.tiV1]));
    expect(state.holdings.map((holding) => holding.contractId)).toEqual(['00c']);
    expect(state.balances).toEqual([
      expect.objectContaining({
        source: 'token-standard',
        metadata: { name: 'Example', symbol: 'EXA', decimals: 0 },
      }),
    ]);
    expect(state.transferOffers.incoming).toEqual([
      expect.objectContaining({
        contractId: '00m',
        mint: true,
        sender: TA,
        registry: 'token-standard',
        expired: false,
      }),
    ]);
    const [token] = walletTokens(state).filter((entry) => entry.isTokenStandard);
    expect(token).toMatchObject({
      capabilities: { send: false, burn: false, preapprove: false, answerOffers: true, answerMintOffers: false },
      preapprovalStatus: 'unknown',
      canReclaim: false,
    });
  });

  it('reads only standard interfaces, and passes on no extra views, for a registry that names none', async () => {
    const { wallet, provider } = setup();
    const state = await wallet.loadState();
    expect(provider.reads.flat()).not.toContain(KEY.profile);
    expect(provider.reads[0]?.filter((filter) => filter.includes('+view')).sort()).toEqual(
      [KEY.holdingV2, KEY.holdingV1, KEY.tiV2, KEY.tiV1].sort()
    );
    expect(state.holdings[0]).not.toHaveProperty('interfaceViews');
    expect(state.transferOffers.incoming[0]).not.toHaveProperty('interfaceViews');
  });

  it('passes on the raw views of the extra interfaces a registry names, keyed by the configured id', async () => {
    const withoutProfile = exampleHolding('00plain', { profile: false });
    const { wallet, provider } = setup({
      extraInterfaceIds: [PROFILE_ID],
      contracts: [exampleHolding('00c'), withoutProfile, mintOffer('00m'), lookalike, unconfigured],
    });
    const state = await wallet.loadState();
    // One snapshot: the standard interfaces and the extra one, each once.
    expect(provider.reads).toHaveLength(1);
    expect(provider.reads[0]?.filter((filter) => filter === KEY.profile)).toEqual([KEY.profile]);
    // Trust is unchanged: the look-alike and the unconfigured registry's holding are still left out.
    expect(state.holdings.map((holding) => holding.contractId)).toEqual(['00c', '00plain']);
    expect(state.holdings[0]?.interfaceViews).toEqual({ [PROFILE_ID]: PROFILE_VIEW });
    // A contract without the extra interface's view carries none.
    expect(state.holdings[1]).not.toHaveProperty('interfaceViews');
    expect(state.transferOffers.incoming[0]?.interfaceViews).toEqual({ [PROFILE_ID]: PROFILE_VIEW });
    expect(state.registryInterfacesUnavailable).toEqual([]);
  });

  it('passes extra views on only for the registry that names the interface', async () => {
    const otherRegistry = fakeFetch((call) =>
      call.url.endsWith('/registry/metadata/v1/info') ? { json: { adminId: OTHER } } : { status: 404, text: '' }
    );
    const { wallet } = setup({
      extraInterfaceIds: [PROFILE_ID],
      party: HOLDER,
      contracts: [exampleHolding('00c'), exampleHolding('00o', { admin: OTHER, signatories: [OTHER] })],
      registries: [{ url: `${REGISTRY_URL}/other`, adminParty: OTHER, fetch: otherRegistry.fetch }],
    });
    const { holdings } = await wallet.loadState();
    expect(holdings.map((holding) => holding.contractId)).toEqual(['00c', '00o']);
    expect(holdings[0]?.interfaceViews).toEqual({ [PROFILE_ID]: PROFILE_VIEW });
    // Its contract has the view too (the read asked for it), but its registry does not name the interface.
    expect(holdings[1]).not.toHaveProperty('interfaceViews');
  });

  it('accepts and rejects a mint offer that implements V1 through V1, with the V1 registry context', async () => {
    // The holder's signer then needs only the CIP-56 V1 TransferInstruction choices, whatever the registry.
    const { wallet, provider, registryCalls } = setup();
    await wallet.acceptTransferOffer('00m');
    const contextCalls = (): string[] =>
      registryCalls.filter((call) => call.url.includes('/choice-contexts/')).map((call) => call.url);
    expect(contextCalls()).toEqual([`${REGISTRY_URL}/registry/transfer-instruction/v1/00m/choice-contexts/accept`]);
    expect(provider.submissions[0]?.commands).toEqual([transferInstructionCommand('00m', 'accept', { values: {} })]);
    expect(provider.submissions[0]?.commands[0]).toEqual({
      ExerciseCommand: {
        templateId:
          '#splice-api-token-transfer-instruction-v1:Splice.Api.Token.TransferInstructionV1:TransferInstruction',
        contractId: '00m',
        choice: 'TransferInstruction_Accept',
        choiceArgument: { extraArgs: { context: { values: {} }, meta: { values: {} } } },
      },
    });
    expect(provider.submissions[0]?.actAs).toEqual([HOLDER]);
    await wallet.rejectTransferOffer('00m');
    expect(contextCalls()[1]).toBe(`${REGISTRY_URL}/registry/transfer-instruction/v1/00m/choice-contexts/reject`);
    expect(provider.submissions[1]?.commands).toEqual([transferInstructionCommand('00m', 'reject', { values: {} })]);
  });

  it('answers an offer that implements only V2 through V2, acting as the holder alone', async () => {
    const { wallet, provider, registryCalls } = setup({ contracts: [mintOffer('00v2', { v1: false })] });
    await wallet.acceptTransferOffer('00v2');
    expect(registryCalls.filter((call) => call.url.includes('/choice-contexts/')).map((call) => call.url)).toEqual([
      `${REGISTRY_URL}/registry/transfer-instruction/v2/00v2/choice-contexts/accept`,
    ]);
    expect(provider.submissions[0]?.commands).toEqual([
      transferInstructionV2Command('00v2', 'accept', HOLDER, { values: {} }),
    ]);
    expect(provider.submissions[0]?.actAs).toEqual([HOLDER]);
  });

  it('withdraws a regular offer that implements V1 and V2 through V1, as its sender', async () => {
    // Only a mint offer's withdrawal goes through V2; every other answer stays on V1 when the contract implements it.
    const { wallet, provider, registryCalls } = setup({
      party: OTHER,
      contracts: [mintOffer('00o', { sender: OTHER })],
    });
    const [offer, ...others] = (await wallet.loadState()).transferOffers.outgoing;
    expect(others).toEqual([]);
    expect(offer).toMatchObject({ contractId: '00o', sender: OTHER, standards: ['v1', 'v2'] });
    expect(offer?.mint).not.toBe(true);
    await wallet.withdrawTransferOffer('00o');
    expect(registryCalls.filter((call) => call.url.includes('/choice-contexts/')).map((call) => call.url)).toEqual([
      `${REGISTRY_URL}/registry/transfer-instruction/v1/00o/choice-contexts/withdraw`,
    ]);
    expect(provider.submissions[0]?.commands).toEqual([transferInstructionCommand('00o', 'withdraw', { values: {} })]);
    expect(provider.submissions[0]?.actAs).toEqual([OTHER]);
  });

  it('refuses an offer the party is not on, before asking the registry', async () => {
    // Another receiver's offer is not in the holder's lists at all.
    const holder = setup({ contracts: [mintOffer('00m', { receiver: OTHER })], party: HOLDER });
    await expect(holder.wallet.acceptTransferOffer('00m')).rejects.toMatchObject({ code: 'not-found' });
    expect(holder.registryCalls).toEqual([]);
    expect(holder.provider.submissions).toEqual([]);
    // The admin's own mint offer is outgoing for it: it may withdraw it, but not accept it. The withdrawal goes through
    // V2 although the offer implements V1: the V1 view's sender is the stub party, which the ledger would refuse.
    const asAdmin = setup({ party: TA, contracts: [mintOffer('00m')] });
    await expect(asAdmin.wallet.acceptTransferOffer('00m')).rejects.toMatchObject({ code: 'not-found' });
    expect(asAdmin.registryCalls.filter((call) => call.url.includes('/choice-contexts/'))).toEqual([]);
    expect(asAdmin.provider.submissions).toEqual([]);
    await asAdmin.wallet.withdrawTransferOffer('00m');
    expect(
      asAdmin.registryCalls.filter((call) => call.url.includes('/choice-contexts/')).map((call) => call.url)
    ).toEqual([`${REGISTRY_URL}/registry/transfer-instruction/v2/00m/choice-contexts/withdraw`]);
    expect(asAdmin.provider.submissions[0]?.commands).toEqual([
      transferInstructionV2Command('00m', 'withdraw', TA, { values: {} }),
    ]);
  });

  it('refuses an action its availableActions do not let the party take alone, before asking the registry', async () => {
    /** The holder's incoming mint offer with `availableActions` replaced. */
    const withActions = (contractId: string, availableActions: unknown[]): ActiveContract => {
      const offer = mintOffer(contractId);
      const [v2, ...rest] = offer.interfaceViews ?? [];
      return {
        ...offer,
        interfaceViews: [view(TI_V2, { ...(v2?.viewValue as JsonObject), availableActions } as JsonObject), ...rest],
      };
    };
    const accept = { tag: 'TIA_Accept', value: {} };
    const reject = { tag: 'TIA_Reject', value: {} };
    const withdraw = { tag: 'TIA_Withdraw', value: {} };
    // Listed as incoming for the holder, but only another party may reject it.
    const rejectOther = setup({
      contracts: [
        withActions('00r', [
          [accept, [[HOLDER]]],
          [reject, [[OTHER]]],
          [withdraw, [[TA]]],
        ]),
      ],
    });
    expect((await rejectOther.wallet.loadState()).transferOffers.incoming.map((offer) => offer.contractId)).toEqual([
      '00r',
    ]);
    const callsAfterLoad = rejectOther.registryCalls.length;
    await expect(rejectOther.wallet.rejectTransferOffer('00r')).rejects.toThrow(`does not let ${HOLDER} reject it`);
    expect(rejectOther.registryCalls.slice(callsAfterLoad)).toEqual([]);
    expect(rejectOther.provider.submissions).toEqual([]);
    // No accept group names the holder at all.
    const noAccept = setup({
      contracts: [
        withActions('00a', [
          [reject, [[HOLDER]]],
          [withdraw, [[TA]]],
        ]),
      ],
    });
    await expect(noAccept.wallet.acceptTransferOffer('00a')).rejects.toThrow(`does not let ${HOLDER} accept it`);
    expect(noAccept.registryCalls).toEqual([]);
    expect(noAccept.provider.submissions).toEqual([]);
    // An accept that needs the holder and another party together.
    const both = setup({ contracts: [withActions('00j', [[accept, [[HOLDER, OTHER]]]])] });
    await expect(both.wallet.acceptTransferOffer('00j')).rejects.toThrow(`does not let ${HOLDER} accept it alone`);
    expect(both.registryCalls).toEqual([]);
    expect(both.provider.submissions).toEqual([]);
  });

  it('refuses a V1-only mint offer withdrawal, and answers a V1-only offer through V1', async () => {
    const asAdmin = setup({ party: TA, contracts: [mintOffer('00m1', { v2: false })] });
    await expect(asAdmin.wallet.withdrawTransferOffer('00m1')).rejects.toThrow('only the V1 TransferInstruction');
    const holder = setup({ contracts: [mintOffer('00m1', { v2: false })] });
    await holder.wallet.rejectTransferOffer('00m1');
    expect(holder.registryCalls.map((call) => call.url)).toContain(
      `${REGISTRY_URL}/registry/transfer-instruction/v1/00m1/choice-contexts/reject`
    );
    expect(holder.provider.submissions[0]?.commands[0]).toMatchObject({
      ExerciseCommand: {
        templateId:
          '#splice-api-token-transfer-instruction-v1:Splice.Api.Token.TransferInstructionV1:TransferInstruction',
        choice: 'TransferInstruction_Reject',
      },
    });
  });

  it('fails closed when the registry URL serves another admin: nothing is submitted', async () => {
    const { wallet, provider } = setup({ adminId: OTHER });
    await expect(wallet.acceptTransferOffer('00m')).rejects.toBeInstanceOf(RegistryResponseError);
    expect(provider.submissions).toEqual([]);
    // The holding is still listed (the admin is pinned), without the unconfirmed registry's metadata.
    const state = await wallet.loadState();
    expect(state.holdings.map((holding) => holding.contractId)).toEqual(['00c']);
    expect(state.balances[0]?.metadata).toBeUndefined();
  });

  it('does not list a mint offer the registry did not sign', async () => {
    const { wallet } = setup({ contracts: [mintOffer('00m', { signatories: [OTHER, TA] })] });
    // Signed by the admin but not by the required issuer.
    expect((await wallet.loadState()).transferOffers.incoming).toEqual([]);
  });

  it('refuses to transfer a token the party holds through a configured registry', async () => {
    const { wallet, provider } = setup();
    const refusal = wallet.planTransfer({ receiver: OTHER, instrumentId: TOKEN, amount: '1' });
    await expect(refusal).rejects.toBeInstanceOf(WalletError);
    await expect(refusal).rejects.toThrow('cannot be transferred through this wallet yet');
    expect(provider.submissions).toEqual([]);
  });

  it('refuses to burn a token the party holds through a configured registry', async () => {
    const { wallet, provider } = setup();
    const refusal = wallet.requestBurn({ instrumentId: TOKEN, amount: '1', reference: 'r-1' });
    await expect(refusal).rejects.toBeInstanceOf(WalletError);
    await expect(refusal).rejects.toThrow('cannot be burned through this wallet');
    const prepared = wallet.prepare({ type: 'requestBurn', instrumentId: TOKEN, amount: '1', reference: 'r-1' });
    await expect(prepared).rejects.toThrow('cannot be burned through this wallet');
    expect(provider.submissions).toEqual([]);
  });

  it('does not read token-standard holdings to transfer or burn a DA instrument the party holds under a shared admin', async () => {
    const daOfAdmin = { admin: TA, id: 'DA-TOKEN' };
    const { wallet, provider } = setup({
      daHoldings: [daHolding('00da', '5', { instrument: { source: TA, id: 'DA-TOKEN' } })],
    });
    const settle = async (call: () => Promise<unknown>): Promise<void> => {
      await call().then(
        () => undefined,
        () => undefined
      );
    };
    await settle(async () => wallet.planTransfer({ receiver: OTHER, instrumentId: daOfAdmin, amount: '1' }));
    await settle(async () => wallet.requestBurn({ instrumentId: daOfAdmin, amount: '1', reference: 'r-3' }));
    // Only DA template reads: no interface filter that could also match Canton Coin's holdings.
    expect(provider.reads.flat().filter((filter) => filter.includes('+view'))).toEqual([]);
  });

  it('leaves a DA instrument of the same admin to the DA path: no token-standard refusal', async () => {
    const daOfAdmin = { admin: TA, id: 'DA-TOKEN' };
    const { wallet } = setup({
      daHoldings: [daHolding('00da', '5', { instrument: { source: TA, id: 'DA-TOKEN' } })],
    });
    // The DA path runs: the fake DA utilities answer only the operator, so each call ends there, never in a refusal.
    // One call at a time: the wallet refuses concurrent calls as busy.
    const calls: Array<() => Promise<unknown>> = [
      async () => wallet.planTransfer({ receiver: OTHER, instrumentId: daOfAdmin, amount: '1' }),
      async () => wallet.requestBurn({ instrumentId: daOfAdmin, amount: '1', reference: 'r-2' }),
      async () => wallet.createTransferPreapproval({ instrumentAdmin: TA }),
    ];
    for (const call of calls) {
      const outcome = await call().then(
        () => 'ok',
        (error: unknown) => String(error)
      );
      expect(outcome).not.toContain('through this wallet');
      expect(outcome).not.toContain('busy');
    }
  });

  it('refuses a prepared transfer of a configured registry instrument as planTransfer does', async () => {
    const { wallet, provider } = setup();
    await expect(
      wallet.prepare({ type: 'transfer', request: { receiver: OTHER, instrumentId: TOKEN, amount: '1' } })
    ).rejects.toThrow('cannot be transferred through this wallet yet');
    expect(provider.submissions).toEqual([]);
  });

  it('reads only the interfaces the configured registries name', async () => {
    const { wallet, provider } = setup({
      interfaces: ['holding-v2', 'transfer-instruction-v2'],
    });
    const state = await wallet.loadState();
    // No V1 filter: with Canton Coin off, nothing reads Canton Coin's holdings or transfer instructions.
    expect(provider.reads[0]).toEqual(expect.arrayContaining([KEY.holdingV2, KEY.tiV2]));
    expect(provider.reads[0]).not.toContain(KEY.holdingV1);
    expect(provider.reads[0]).not.toContain(KEY.tiV1);
    expect(state.holdings.map((holding) => holding.contractId)).toEqual(['00c']);
    // The mint offer is read through V2 alone, so it is answered through V2.
    expect(state.transferOffers.incoming).toEqual([
      expect.objectContaining({ contractId: '00m', standards: ['v2'], standard: 'v2' }),
    ]);
    await wallet.acceptTransferOffer('00m');
    expect(provider.reads[provider.reads.length - 1]).not.toContain(KEY.tiV1);
    expect(provider.submissions[0]?.commands).toEqual([
      transferInstructionV2Command('00m', 'accept', HOLDER, { values: {} }),
    ]);
  });

  it('reads exactly the DA templates without registries, as before', async () => {
    const provider = fakeProvider({});
    const da = fakeFetch((call) =>
      call.url.endsWith('/api/utilities/v0/operator') ? { json: { partyId: OPERATOR } } : { status: 404, text: '' }
    );
    const wallet = createWallet({
      provider,
      partyId: HOLDER,
      network: 'devnet',
      registry: { fetch: da.fetch },
      cantonCoin: false,
      now: () => NOW,
    } as WalletInternalOptions);
    await wallet.loadState();
    expect(provider.reads).toHaveLength(1);
    expect(provider.reads[0]?.every((filter) => !filter.includes('+view'))).toBe(true);
  });

  /** A participant without the package of the interface read through `key`, refusing any read that names it. */
  const withoutPackage =
    (key: string, message: string) =>
    (resource: string, body: unknown): void => {
      if (resource === '/v2/state/active-contracts' && acsFilter(body).templateIds.includes(key)) {
        throw new RpcError(-32603, message);
      }
    };

  it('leaves out a standard interface whose package the participant does not have, and still reads the rest', async () => {
    const { wallet, provider } = setup({
      beforeLedgerApi: withoutPackage(
        KEY.tiV2,
        'PACKAGE_NAMES_NOT_FOUND(11,abcd1234): The following package names do not match upgradable packages uploaded on this participant: [splice-api-token-transfer-instruction-v2].'
      ),
    });
    const state = await wallet.loadState();
    expect(provider.reads).toHaveLength(1);
    expect(provider.reads[0]).not.toContain(KEY.tiV2);
    expect(provider.reads[0]).toEqual(expect.arrayContaining([KEY.holdingV2, KEY.holdingV1, KEY.tiV1]));
    // The holding is still listed, and the offer through its V1 view.
    expect(state.holdings.map((holding) => holding.contractId)).toEqual(['00c']);
    expect(state.transferOffers.incoming).toEqual([expect.objectContaining({ contractId: '00m', standards: ['v1'] })]);
    // The state says which registry interface it was read without, by name.
    expect(state.registryInterfacesUnavailable).toEqual(['transfer-instruction-v2']);
  });

  it('leaves out an extra interface whose package the participant does not have, and names it by its id', async () => {
    const { wallet, provider } = setup({
      extraInterfaceIds: [PROFILE_ID],
      beforeLedgerApi: withoutPackage(
        KEY.profile,
        'PACKAGE_NAMES_NOT_FOUND(11,abcd1234): The following package names do not match upgradable packages uploaded on this participant: [example-profile-v1].'
      ),
    });
    const state = await wallet.loadState();
    expect(provider.reads).toHaveLength(1);
    expect(provider.reads[0]).not.toContain(KEY.profile);
    expect(provider.reads[0]).toEqual(expect.arrayContaining([KEY.holdingV2, KEY.holdingV1, KEY.tiV2, KEY.tiV1]));
    // The holding and the offer are still listed, without the views the read could not ask for.
    expect(state.holdings.map((holding) => holding.contractId)).toEqual(['00c']);
    expect(state.holdings[0]).not.toHaveProperty('interfaceViews');
    expect(state.transferOffers.incoming.map((offer) => offer.contractId)).toEqual(['00m']);
    expect(state.registryInterfacesUnavailable).toEqual([PROFILE_ID]);
    // The refusal of a transfer reads the standard holding interfaces only, so it is not affected.
    await expect(wallet.planTransfer({ receiver: OTHER, instrumentId: TOKEN, amount: '1' })).rejects.toThrow(
      'cannot be transferred through this wallet yet'
    );
  });

  it('leaves out every registry interface when the refusal does not say which, and keeps the DA state', async () => {
    const { wallet, provider } = setup({
      extraInterfaceIds: [PROFILE_ID],
      beforeLedgerApi: withoutPackage(
        KEY.profile,
        'TEMPLATES_OR_INTERFACES_NOT_FOUND(11,abcd1234): Interfaces do not exist'
      ),
    });
    const state = await wallet.loadState();
    expect(provider.reads).toHaveLength(1);
    expect(provider.reads[0]?.some((filter) => filter.includes('+view'))).toBe(false);
    expect(state.holdings).toEqual([]);
    // Nothing of the registries was read, and the state says so.
    expect(state.registryInterfacesUnavailable).toEqual([
      'holding-v2',
      'holding-v1',
      'transfer-instruction-v2',
      'transfer-instruction-v1',
      PROFILE_ID,
    ]);
  });

  it('matches a refusal that names the interface in package-id form, and leaves out only that one', async () => {
    const { wallet, provider } = setup({
      extraInterfaceIds: [PROFILE_ID],
      beforeLedgerApi: withoutPackage(
        KEY.profile,
        'TEMPLATES_OR_INTERFACES_NOT_FOUND(11,abcd1234): Interfaces do not exist: [0123456789abcdef:Example.Profile.V1:Profile].'
      ),
    });
    const state = await wallet.loadState();
    expect(provider.reads).toHaveLength(1);
    expect(provider.reads[0]).not.toContain(KEY.profile);
    expect(provider.reads[0]).toEqual(expect.arrayContaining([KEY.holdingV2, KEY.holdingV1, KEY.tiV2, KEY.tiV1]));
    expect(state.holdings.map((holding) => holding.contractId)).toEqual(['00c']);
    expect(state.registryInterfacesUnavailable).toEqual([PROFILE_ID]);
  });

  it('matches a refusal of an extra interface configured in package-id form', async () => {
    const packageId = 'cd'.repeat(32);
    const extraId = `${packageId}:Example.Profile.V1:Profile`;
    const { wallet, provider } = setup({
      extraInterfaceIds: [extraId],
      beforeLedgerApi: withoutPackage(
        `${extraId}+view`,
        `TEMPLATES_OR_INTERFACES_NOT_FOUND(11,abcd1234): Interfaces do not exist: [${extraId}].`
      ),
    });
    const state = await wallet.loadState();
    expect(provider.reads).toHaveLength(1);
    expect(provider.reads[0]).not.toContain(`${extraId}+view`);
    expect(state.registryInterfacesUnavailable).toEqual([extraId]);
  });

  it('reports no unavailable registry interface when every read is answered', async () => {
    const { wallet } = setup({ extraInterfaceIds: [PROFILE_ID] });
    expect((await wallet.loadState()).registryInterfacesUnavailable).toEqual([]);
  });

  it('does not retry a read that failed for another reason', async () => {
    const { wallet, provider } = setup({
      beforeLedgerApi: withoutPackage(KEY.tiV2, 'PERMISSION_DENIED(7,abcd1234): not allowed'),
    });
    await expect(wallet.loadState()).rejects.toThrow('PERMISSION_DENIED');
    expect(provider.reads).toEqual([]);
    expect(provider.ledgerCalls().filter((call) => call.endsWith('/active-contracts'))).toHaveLength(1);
  });

  it('lets only the sender withdraw a V1-only instruction in an internal workflow', async () => {
    const internal = { tag: 'TransferPendingInternalWorkflow', value: { pendingActions: [] } };
    const holder = setup({ contracts: [mintOffer('00w', { v2: false, sender: OTHER, v1Status: internal })] });
    const [listed] = (await holder.wallet.loadState()).transferOffers.incoming;
    expect(listed).toMatchObject({ contractId: '00w', v1Status: 'pending-internal-workflow' });
    await expect(holder.wallet.acceptTransferOffer('00w')).rejects.toThrow(`does not let ${HOLDER} accept it`);
    await expect(holder.wallet.rejectTransferOffer('00w')).rejects.toThrow(`does not let ${HOLDER} reject it`);
    expect(holder.registryCalls.filter((call) => call.url.includes('/choice-contexts/'))).toEqual([]);
    expect(holder.provider.submissions).toEqual([]);
    const sender = setup({
      party: OTHER,
      contracts: [mintOffer('00w', { v2: false, sender: OTHER, v1Status: internal })],
    });
    await sender.wallet.withdrawTransferOffer('00w');
    expect(sender.provider.submissions[0]?.commands).toEqual([
      transferInstructionCommand('00w', 'withdraw', { values: {} }),
    ]);
  });

  it('lets the registry admin accept a mint offer addressed to itself, and still withdraw it', async () => {
    const { wallet, provider } = setup({ party: TA, contracts: [mintOffer('00s', { receiver: TA })] });
    const { incoming, outgoing } = (await wallet.loadState()).transferOffers;
    expect(incoming.map((offer) => offer.contractId)).toEqual(['00s']);
    expect(outgoing.map((offer) => offer.contractId)).toEqual(['00s']);
    await wallet.acceptTransferOffer('00s');
    expect(provider.submissions[0]?.commands).toEqual([transferInstructionCommand('00s', 'accept', { values: {} })]);
    await wallet.withdrawTransferOffer('00s');
    expect(provider.submissions[1]?.commands).toEqual([
      transferInstructionV2Command('00s', 'withdraw', TA, { values: {} }),
    ]);
  });
});
