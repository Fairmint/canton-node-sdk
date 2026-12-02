/**
 * Readers for the registry contracts a holder acts on: DA's mint offers, transfer offers, burn requests and transfer
 * preapprovals, Canton Coin's transfer instructions (as transfer offers), and the transfer instructions of the
 * token-standard registries the caller configured (V2 and V1, mint offers included). Each returns null for a contract
 * of another template or package, or one whose create argument or view does not read.
 */
import { AMULET_INSTRUMENT_ID, AMULET_TEMPLATES } from './amulet/constants';
import { readInstrumentId } from './instrument';
import { isRecord, nonEmptyString } from './json';
import { DA_REGISTRY_TEMPLATES } from '../da-registry/templates';
import { isTemplate } from './templates';
import { interfaceViewValue, readTokenStandardAccount, type TokenStandardAccount } from './holding-view';
import type { TransferInstructionStandard } from './token-registry';
import type { ActiveContract, InstrumentId } from './types';
import {
  TOKEN_STANDARD_V1_REASON_META_KEY,
  TOKEN_STANDARD_V1_TRANSFER_INSTRUCTION_INTERFACE_ID,
} from '../utils/token-standard/v1/constants';
import {
  TOKEN_STANDARD_V1_SPECIAL_ACCOUNT_OWNER_STUB,
  TOKEN_STANDARD_V2_MINT_ACCOUNT_ID,
  TOKEN_STANDARD_V2_SENDER_ACCOUNT_ID_META_KEY,
  TOKEN_STANDARD_V2_TRANSFER_INSTRUCTION_INTERFACE_ID,
  TokenStandardV2TransferInstructionAction,
} from '../utils/token-standard/v2/constants';

interface RegistryParties {
  /** DA's operator party. */
  readonly operator: string;
  /** The registry provider serving the registrar; trusted only when the registry client lists it for the registrar. */
  readonly provider: string;
}

export interface MintOffer extends RegistryParties {
  readonly contractId: string;
  readonly holder: string;
  readonly instrumentId: InstrumentId;
  readonly amount: string;
  readonly reference: string;
  /**
   * The mint's reason metadata (the issuer's note to the holder), null when there is none. The wallet always sets it;
   * optional so an object built without it still type-checks, and absent reads as null.
   */
  readonly memo?: string | null;
  readonly requestedAt: string;
  readonly executeBefore: string;
}

/**
 * Which registry a transfer offer is under: DA's Utility Registry, Canton Coin's (the DSO's, served by Scan), or a
 * token-standard registry the caller configured by URL and admin party (`WalletOptions.registries`).
 */
export type TransferOfferRegistry = 'da' | 'amulet' | 'token-standard';

/** An action on a pending transfer instruction, as a V2 view's `availableActions` lists it. */
export type TransferInstructionActionName = 'accept' | 'reject' | 'withdraw';

/**
 * A pending CIP-56 or CIP-0112 transfer (a TransferInstruction) to or from the wallet party: a DA `TransferOffer`, a
 * Canton Coin `AmuletTransferInstruction`, or a configured registry's transfer instruction. One shape, so an inbox
 * lists them alike. For Canton Coin, `operator` and `provider` are both the DSO party, which runs its own registry; for
 * a configured registry, both are its admin party.
 *
 * A mint offer of a token-standard registry (a transfer instruction from the CIP-0112 mint account, which has no owner)
 * is an incoming offer with `mint: true`, and its `sender` is the instrument admin (the account's principal). Read
 * through V1, the mint account appears as the stub party `TOKEN_STANDARD_V1_SPECIAL_ACCOUNT_OWNER_STUB`; the wallet
 * reports it the same way.
 */
export interface TransferOffer extends RegistryParties {
  /**
   * Which registry the offer is under. The wallet always sets it; optional so an object built without it (a test
   * double, a cached state) still type-checks, and absent reads as `'da'`.
   */
  readonly registry?: TransferOfferRegistry;
  readonly contractId: string;
  readonly sender: string;
  readonly receiver: string;
  readonly instrumentId: InstrumentId;
  readonly amount: string;
  /** The transfer's reason metadata (the sender's memo), when present. */
  readonly memo: string | null;
  readonly requestedAt: string;
  readonly executeBefore: string;
  /**
   * Whether `executeBefore` had passed, by the wallet's clock, when the state was read: the receiver can no longer
   * accept it, but the sender's tokens stay locked until the sender withdraws it (or the receiver rejects it). Set by
   * `loadState`; absent on an offer read another way, which reads as not expired.
   */
  readonly expired?: boolean;
  /**
   * The holding the offer locked, when the offer names it: a Canton Coin offer's `LockedAmulet`. Absent for DA offers,
   * whose create argument names no locked holding.
   */
  readonly lockedHoldingCid?: string;
  /**
   * For a token-standard registry's offer: the `TransferInstruction` interface version the wallet accepts, rejects and
   * withdraws it through. `v1` whenever the contract implements V1 (the CIP-56 choices every token-standard wallet
   * policy already allows), `v2` only for a contract that implements V2 alone. The one exception is the withdrawal of a
   * mint offer, which always goes through V2 (see {@link TransferOffer.standards}).
   */
  readonly standard?: TransferInstructionStandard;
  /**
   * For a token-standard registry's offer: every `TransferInstruction` interface version the contract implements (its
   * views that read), V1 first. A mint offer's V1 view names the stub party as its sender, so only its V2 choice can
   * withdraw it: the instrument admin withdraws a mint offer through V2, and one without V2 cannot be withdrawn.
   */
  readonly standards?: readonly TransferInstructionStandard[];
  /** True for a mint offer: the transfer comes from the CIP-0112 mint account, and `sender` is the instrument admin. */
  readonly mint?: boolean;
  /** The V2 sender and receiver accounts, for a contract that implements V2. */
  readonly senderAccount?: TokenStandardAccount;
  readonly receiverAccount?: TokenStandardAccount;
  /**
   * For a contract that implements V2: who may take each standard action (groups of parties acting together), from its
   * V2 view. The wallet refuses an action whose groups do not include the wallet party alone, whichever version it then
   * exercises.
   */
  readonly availableActions?: Readonly<
    Partial<Record<TransferInstructionActionName, ReadonlyArray<readonly string[]>>>
  >;
  /**
   * For a contract that implements V1: its V1 `status`. `pending-receiver-acceptance` is the only state in which the
   * receiver may accept or reject it; in `pending-internal-workflow` the registry is still acting on it, and only its
   * sender may withdraw it. Without a V2 view, this decides what the wallet lets a party do (see {@link partyMayAct}).
   */
  readonly v1Status?: TransferInstructionV1Status;
  /**
   * For a token-standard registry's offer read in a state snapshot: the raw views of the registry's extra interfaces
   * (`TokenRegistryOptions.extraInterfaceIds`) the contract implements, keyed by the interface id as configured. Set
   * only when the offer's registry names extra interfaces and the contract has at least one of their views. Neither
   * decoded nor checked by the wallet.
   */
  readonly interfaceViews?: Readonly<Record<string, unknown>>;
}

/** A V1 `TransferInstructionStatus`: `TransferPendingReceiverAcceptance` or `TransferPendingInternalWorkflow`. */
export type TransferInstructionV1Status = 'pending-receiver-acceptance' | 'pending-internal-workflow';

export interface BurnRequest extends RegistryParties {
  readonly contractId: string;
  readonly holder: string;
  readonly instrumentId: InstrumentId;
  readonly amount: string;
  readonly reference: string;
  /**
   * The burn's reason metadata, null when there is none. The wallet always sets it; optional like `MintOffer.memo`, and
   * absent reads as null.
   */
  readonly memo?: string | null;
  readonly requestedAt: string;
  readonly executeBefore: string;
  /** The holding DA locked for the burn: the registrar's accept burns it, a reject or cancel unlocks it. */
  readonly lockedHoldingCid: string;
}

/** The receiver's standing acceptance of an instrument admin's transfers, so they complete at once. */
export interface TransferPreapproval {
  readonly contractId: string;
  /** DA's operator party. */
  readonly operator: string;
  readonly receiver: string;
  readonly instrumentAdmin: string;
  /** The instruments it covers; empty: every instrument of `instrumentAdmin`. */
  readonly instrumentIds: readonly string[];
}

/** What a transfer preapproval covers: an instrument admin and its instrument ids (empty: every instrument of it). */
export interface PreapprovalScope {
  readonly instrumentAdmin: string;
  /** Empty: every instrument of `instrumentAdmin`. */
  readonly instrumentIds: readonly string[];
  /**
   * DA's operator party the preapproval is (or would be) made under. When a request names one, only a preapproval of
   * that operator covers it: one made under another operator is not the preapproval the registry looks up.
   */
  readonly operator?: string;
}

/**
 * The first of `existing` that already covers `request`, or null: a preapproval covers a request of its own admin (and,
 * when the request names one, of its operator) when it covers every instrument of the admin (empty `instrumentIds`), or
 * when the request lists instrument ids and it names them all. An issuer-wide request is covered only by an issuer-wide
 * preapproval. This is the rule `createTransferPreapproval` refuses with `already-exists` by; a page can use it to hide
 * or disable the button.
 */
export function coveringPreapproval<T extends PreapprovalScope>(
  existing: readonly T[],
  request: PreapprovalScope
): T | null {
  return (
    existing.find(
      (candidate) =>
        candidate.instrumentAdmin === request.instrumentAdmin &&
        (request.operator === undefined || candidate.operator === request.operator) &&
        (candidate.instrumentIds.length === 0 ||
          (request.instrumentIds.length > 0 &&
            request.instrumentIds.every((id) => candidate.instrumentIds.includes(id))))
    ) ?? null
  );
}

/** Fields that must all be non-empty strings, or null. */
function strings<K extends string>(source: Record<string, unknown>, keys: readonly K[]): Record<K, string> | null {
  const result: Partial<Record<K, string>> = {};
  for (const key of keys) {
    const value = nonEmptyString(source[key]);
    if (value === undefined) return null;
    result[key] = value;
  }
  return result as Record<K, string>;
}

/** Text fields that may be empty (a reference can be ""). */
function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** The reason (memo) a CIP-56 payload's `meta.values` carries, or null when there is none. */
function reasonMemo(payload: Record<string, unknown>): string | null {
  const { meta } = payload;
  const values = isRecord(meta) ? meta['values'] : undefined;
  return isRecord(values) ? text(values[TOKEN_STANDARD_V1_REASON_META_KEY]) : null;
}

function argumentsOf(contract: ActiveContract, templateId: string): Record<string, unknown> | null {
  return isTemplate(contract, templateId) ? contract.createArgument : null;
}

/**
 * A DA `MintOffer` (`{operator, provider, mint: {instrumentId, amount, holder, reference, requestedAt, executeBefore,
 * meta}}`). `memo` is the mint's `meta` reason, the same key a transfer's memo uses.
 */
export function parseMintOffer(contract: ActiveContract): MintOffer | null {
  const args = argumentsOf(contract, DA_REGISTRY_TEMPLATES.mintOffer);
  const mint = args?.['mint'];
  if (args === null || !isRecord(mint)) return null;
  const parties = strings(args, ['operator', 'provider']);
  const fields = strings(mint, ['holder', 'amount', 'requestedAt', 'executeBefore']);
  const instrumentId = readInstrumentId(mint['instrumentId']);
  const reference = text(mint['reference']);
  if (!parties || !fields || !instrumentId || reference === null) return null;
  return {
    contractId: contract.contractId,
    ...parties,
    ...fields,
    instrumentId,
    reference,
    memo: reasonMemo(mint),
  };
}

/** A DA `TransferOffer` (`{operator, provider, transfer: CIP-56 Transfer}`), a CIP-56 TransferInstruction. */
export function parseTransferOffer(contract: ActiveContract): TransferOffer | null {
  const args = argumentsOf(contract, DA_REGISTRY_TEMPLATES.transferOffer);
  const transfer = args?.['transfer'];
  if (args === null || !isRecord(transfer)) return null;
  const parties = strings(args, ['operator', 'provider']);
  const fields = strings(transfer, ['sender', 'receiver', 'amount', 'requestedAt', 'executeBefore']);
  const instrumentId = readInstrumentId(transfer['instrumentId']);
  if (!parties || !fields || !instrumentId) return null;
  return {
    registry: 'da',
    contractId: contract.contractId,
    ...parties,
    ...fields,
    instrumentId,
    memo: reasonMemo(transfer),
  };
}

/**
 * A Canton Coin `AmuletTransferInstruction` (`AMULET_TEMPLATES.transferInstruction`, `{lockedAmulet, transfer: CIP-56
 * Transfer}`) as a {@link TransferOffer}, or null when it is of another template or package, does not read, is not of
 * Canton Coin under `dsoParty`, or was not signed by both the DSO and its sender (anyone can create a look-alike in
 * their own package; only the signatures prove it).
 */
export function parseAmuletTransferOffer(contract: ActiveContract, dsoParty: string): TransferOffer | null {
  const args = argumentsOf(contract, AMULET_TEMPLATES.transferInstruction);
  const transfer = args?.['transfer'];
  if (args === null || !isRecord(transfer)) return null;
  const fields = strings(transfer, ['sender', 'receiver', 'amount', 'requestedAt', 'executeBefore']);
  const instrumentId = readInstrumentId(transfer['instrumentId']);
  if (!fields || !instrumentId) return null;
  if (instrumentId.admin !== dsoParty || instrumentId.id !== AMULET_INSTRUMENT_ID) return null;
  if (!contract.signatories.includes(dsoParty) || !contract.signatories.includes(fields.sender)) return null;
  const lockedHoldingCid = nonEmptyString(args['lockedAmulet']);
  return {
    registry: 'amulet',
    contractId: contract.contractId,
    operator: dsoParty,
    provider: dsoParty,
    ...fields,
    instrumentId,
    memo: reasonMemo(transfer),
    ...(lockedHoldingCid !== undefined && { lockedHoldingCid }),
  };
}

/** The V2 `availableActions` keys this wallet acts on, by their Daml constructor. */
const AVAILABLE_ACTIONS: Readonly<Record<string, TransferInstructionActionName>> = {
  [TokenStandardV2TransferInstructionAction.accept]: 'accept',
  [TokenStandardV2TransferInstructionAction.reject]: 'reject',
  [TokenStandardV2TransferInstructionAction.withdraw]: 'withdraw',
};

/**
 * A V2 view's `availableActions` (a Daml `Map TransferInstructionAction [[Party]]`, which the JSON API encodes as a
 * list of `[key, value]` pairs, the key `{tag: 'TIA_Accept', value: {}}`), keeping the standard actions; `TIA_Custom`
 * is skipped. Undefined when it does not read.
 */
function readAvailableActions(
  value: unknown
): Partial<Record<TransferInstructionActionName, ReadonlyArray<readonly string[]>>> | undefined {
  if (!Array.isArray(value)) return undefined;
  const actions: Partial<Record<TransferInstructionActionName, ReadonlyArray<readonly string[]>>> = {};
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2) return undefined;
    const [key, groups] = entry as [unknown, unknown];
    const tag = typeof key === 'string' ? key : isRecord(key) ? key['tag'] : undefined;
    if (typeof tag !== 'string') return undefined;
    if (!Array.isArray(groups)) return undefined;
    const parsed: string[][] = [];
    for (const group of groups) {
      if (!Array.isArray(group) || !group.every((party) => nonEmptyString(party) !== undefined)) return undefined;
      parsed.push(group as string[]);
    }
    const action = Object.prototype.hasOwnProperty.call(AVAILABLE_ACTIONS, tag) ? AVAILABLE_ACTIONS[tag] : undefined;
    if (action !== undefined) actions[action] = parsed;
  }
  return actions;
}

/**
 * Whether `party` alone may take `action` on the offer: by its V2 `availableActions` when it has them; otherwise (a
 * V1-only instruction, or a DA or Canton Coin offer) always, except that a V1 instruction pending an internal workflow
 * can only be withdrawn (its V1 status allows no accept or reject). Who the offer's sender and receiver are is checked
 * apart (an offer is incoming or outgoing for the party).
 */
export function partyMayAct(
  offer: Pick<TransferOffer, 'availableActions' | 'v1Status'>,
  action: TransferInstructionActionName,
  party: string
): boolean {
  if (offer.availableActions === undefined) {
    return offer.v1Status !== 'pending-internal-workflow' || action === 'withdraw';
  }
  const groups = offer.availableActions[action] ?? [];
  return groups.some((group) => group.length > 0 && group.every((member) => member === party));
}

/** The fields both transfer views share (`amount`, `instrumentId`, `requestedAt`, `executeBefore`, `meta`), or null. */
function transferCore(transfer: Record<string, unknown>): {
  amount: string;
  requestedAt: string;
  executeBefore: string;
  instrumentId: InstrumentId;
  memo: string | null;
} | null {
  const fields = strings(transfer, ['amount', 'requestedAt', 'executeBefore']);
  const instrumentId = readInstrumentId(transfer['instrumentId']);
  if (!fields || !instrumentId) return null;
  return { ...fields, instrumentId, memo: reasonMemo(transfer) };
}

/**
 * A transfer instruction of a token-standard registry as a {@link TransferOffer} with `registry: 'token-standard'`; null
 * when no view reads, or the receiver is not a regular account (a burn is not an offer to anyone). Trust is not checked
 * here: the wallet keeps only offers whose instrument admin is a configured registry that signed them.
 *
 * The offer's fields come from the V2 view when the contract implements V2 (it names the accounts and
 * `availableActions`), else from the V1 view. `standards` lists the versions whose views read, and `standard` is the
 * one the wallet answers through: `v1` whenever the contract implements V1, so a holder only ever exercises the CIP-56
 * V1 choices, `v2` for a contract that implements V2 alone.
 *
 * The sender of a mint offer is the CIP-0112 mint account (V2: no owner, id `cip-112/mint`; V1: the stub party with
 * `cip-112/sender.id` set to `cip-112/mint`): the offer then has `mint: true` and its `sender` is the instrument admin,
 * so it is incoming for its receiver and outgoing for the admin (who may withdraw it through V2 only). A transfer from
 * any other special account is not read.
 */
export function parseTokenStandardTransferOffer(contract: ActiveContract): TransferOffer | null {
  const v2View = interfaceViewValue(contract, TOKEN_STANDARD_V2_TRANSFER_INSTRUCTION_INTERFACE_ID);
  const v1View = interfaceViewValue(contract, TOKEN_STANDARD_V1_TRANSFER_INSTRUCTION_INTERFACE_ID);
  const v1 = v1View === undefined ? null : readV1Offer(contract, v1View);
  if (v2View === undefined) return v1 === null ? null : { ...v1, standard: 'v1', standards: ['v1'] };
  const v2 = readV2Offer(contract, v2View);
  // A V2 view that does not read falls back to the V1 one, as a holding does, so a pending V1 instruction stays
  // answerable (its V2-only actions, such as a mint offer's withdrawal, are then unavailable).
  if (v2 === null) return v1 === null ? null : { ...v1, standard: 'v1', standards: ['v1'] };
  return v1 === null
    ? { ...v2, standard: 'v2', standards: ['v2'] }
    : { ...v2, standard: 'v1', standards: ['v1', 'v2'], ...(v1.v1Status !== undefined && { v1Status: v1.v1Status }) };
}

function readV2Offer(contract: ActiveContract, view: unknown): TransferOffer | null {
  const transfer = isRecord(view) ? view['transfer'] : undefined;
  if (!isRecord(view) || !isRecord(transfer)) return null;
  const core = transferCore(transfer);
  const senderAccount = readTokenStandardAccount(transfer['sender']);
  const receiverAccount = readTokenStandardAccount(transfer['receiver']);
  // Required by CIP-0112 (`Map TransferInstructionAction [[Party]]`): a view without it is malformed, so the offer
  // falls back to its V1 view rather than listing an instruction no one may act on.
  const availableActions = readAvailableActions(view['availableActions']);
  if (!core || !senderAccount || !receiverAccount || !availableActions || receiverAccount.owner === null) return null;
  const mint = senderAccount.owner === null && senderAccount.id === TOKEN_STANDARD_V2_MINT_ACCOUNT_ID;
  if (senderAccount.owner === null && !mint) return null;
  const { admin } = core.instrumentId;
  return {
    registry: 'token-standard',
    contractId: contract.contractId,
    operator: admin,
    provider: admin,
    sender: senderAccount.owner ?? admin,
    receiver: receiverAccount.owner,
    amount: core.amount,
    instrumentId: core.instrumentId,
    memo: core.memo,
    requestedAt: core.requestedAt,
    executeBefore: core.executeBefore,
    ...(mint && { mint }),
    senderAccount,
    receiverAccount,
    availableActions,
  };
}

/** The V1 view's `status` (`{ tag, value }`, or the bare constructor name); undefined when it is neither defined one. */
function readV1Status(value: unknown): TransferInstructionV1Status | undefined {
  const tag = typeof value === 'string' ? value : isRecord(value) ? value['tag'] : undefined;
  if (tag === 'TransferPendingReceiverAcceptance') return 'pending-receiver-acceptance';
  if (tag === 'TransferPendingInternalWorkflow') return 'pending-internal-workflow';
  return undefined;
}

function readV1Offer(contract: ActiveContract, view: unknown): TransferOffer | null {
  const transfer = isRecord(view) ? view['transfer'] : undefined;
  if (!isRecord(view) || !isRecord(transfer)) return null;
  const v1Status = readV1Status(view['status']);
  if (v1Status === undefined) return null;
  const core = transferCore(transfer);
  const parties = strings(transfer, ['sender', 'receiver']);
  if (!core || !parties || parties.receiver === TOKEN_STANDARD_V1_SPECIAL_ACCOUNT_OWNER_STUB) return null;
  let mint = false;
  if (parties.sender === TOKEN_STANDARD_V1_SPECIAL_ACCOUNT_OWNER_STUB) {
    const { meta } = transfer;
    const values = isRecord(meta) ? meta['values'] : undefined;
    mint =
      isRecord(values) && values[TOKEN_STANDARD_V2_SENDER_ACCOUNT_ID_META_KEY] === TOKEN_STANDARD_V2_MINT_ACCOUNT_ID;
    if (!mint) return null;
  }
  const { admin } = core.instrumentId;
  return {
    registry: 'token-standard',
    contractId: contract.contractId,
    operator: admin,
    provider: admin,
    sender: mint ? admin : parties.sender,
    receiver: parties.receiver,
    amount: core.amount,
    instrumentId: core.instrumentId,
    memo: core.memo,
    requestedAt: core.requestedAt,
    executeBefore: core.executeBefore,
    ...(mint && { mint }),
    v1Status,
  };
}

/** A DA `BurnRequest` (`{operator, provider, burn: {..., meta}, lockedHoldingCid}`); `memo` is the burn's `meta` reason. */
export function parseBurnRequest(contract: ActiveContract): BurnRequest | null {
  const args = argumentsOf(contract, DA_REGISTRY_TEMPLATES.burnRequest);
  const burn = args?.['burn'];
  if (args === null || !isRecord(burn)) return null;
  const parties = strings(args, ['operator', 'provider', 'lockedHoldingCid']);
  const fields = strings(burn, ['holder', 'amount', 'requestedAt', 'executeBefore']);
  const instrumentId = readInstrumentId(burn['instrumentId']);
  const reference = text(burn['reference']);
  if (!parties || !fields || !instrumentId || reference === null) return null;
  return {
    contractId: contract.contractId,
    ...parties,
    ...fields,
    instrumentId,
    reference,
    memo: reasonMemo(burn),
  };
}

/** A DA `TransferPreapproval` (`{operator, receiver, instrumentAdmin, instrumentAllowances: [{id}]}`). */
export function parseTransferPreapproval(contract: ActiveContract): TransferPreapproval | null {
  const args = argumentsOf(contract, DA_REGISTRY_TEMPLATES.transferPreapproval);
  const allowances = args?.['instrumentAllowances'];
  if (args === null || !Array.isArray(allowances)) return null;
  const parties = strings(args, ['operator', 'receiver', 'instrumentAdmin']);
  const instrumentIds = allowances.map((allowance: unknown) =>
    isRecord(allowance) ? nonEmptyString(allowance['id']) : undefined
  );
  if (!parties || instrumentIds.includes(undefined)) return null;
  return {
    contractId: contract.contractId,
    ...parties,
    instrumentIds: instrumentIds.filter((id): id is string => id !== undefined),
  };
}

/**
 * Whether a registry contract was made under a trusted registry service of its instrument admin: a trusted provider
 * signed it and it names DA's operator. The create argument alone proves nothing (any party can create a look-alike
 * from its own package with any arguments); only the provider's signature does. DA's operator is an observer of these
 * contracts, not a signatory, so it is checked in the create argument only.
 *
 * `trustedProvidersOf` resolves the providers trusted for an instrument admin (the registry client's
 * `trustedProvidersOf`; by default only the instrument admin itself, a registrar that is its own provider). It is asked
 * for this contract's own instrument admin, and a contract whose provider is not among them is refused, whatever it
 * says.
 */
export function isFromRegistry(
  contract: RegistryParties & { readonly instrumentId: InstrumentId },
  signatories: readonly string[],
  daOperator: string,
  trustedProvidersOf: (instrumentAdmin: string) => readonly string[]
): boolean {
  return (
    contract.operator === daOperator &&
    trustedProvidersOf(contract.instrumentId.admin).includes(contract.provider) &&
    signatories.includes(contract.provider)
  );
}
