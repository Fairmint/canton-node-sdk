/**
 * One wallet party's DA Utility Registry token actions through any CIP-0103 wallet provider: holdings, transfers,
 * transfer offers, mint offers, burn requests and transfer preapprovals. Every write reads its contracts fresh, fetches
 * its choice context from DA's Utilities API, refuses anything that does not check out, and submits as the wallet party
 * only.
 *
 * Canton Coin (on by default, `WalletOptions.cantonCoin`): the party's Canton Coin holdings (Splice `Amulet` and
 * `LockedAmulet`, read through their `HoldingV1` interface view) are listed with its other tokens, and Canton Coin
 * transfer offers (`AmuletTransferInstruction`s, for example a faucet's) beside DA's, to accept, reject or withdraw the
 * same way. Canton Coin is transferred through its registry's CIP-56 transfer factory (Splice's
 * `ExternalPartyAmuletRules`), its preapproval is requested from a provider (`TransferPreapprovalProposal`), and the
 * party's own expired locks are released; it has no holder burn.
 *
 * Trust: a holding counts when its instrument admin (DA's registrar, or for Canton Coin the DSO) and its owner signed
 * it; an offer, a request or a preapproval when it names DA's operator and (offers and requests) a provider trusted for
 * its instrument admin signed it. By default a registrar must be its own provider; `registry.trustedProviders` trusts
 * others (see `isFromRegistry`). A Canton Coin offer counts when it is of Canton Coin and the DSO and its sender signed
 * it. The DSO party is resolved once for both (`createAmuletRegistry`): pinned, else the registry's `adminId`; while it
 * is unconfirmed, no Canton Coin is listed (`WalletState.cantonCoinUnavailable`).
 *
 * Token-standard registries (`WalletOptions.registries`, each by URL and pinned admin party): their holdings and
 * transfer instructions, V2 and V1, mint offers included, are listed when that admin signed them, and the offers are
 * answered through the V1 interface (V2 for a contract that implements only V2, and for the admin's withdrawal of a
 * mint offer) with the registry's own choice contexts, once its `adminId` is confirmed. Their tokens are not
 * transferred or burnt here. The raw views of any further interfaces a registry names (`extraInterfaceIds`) are passed
 * on undecoded, for a library outside this SDK to read.
 */
import {
  cip103Wallet,
  requireSubmitTimeoutMs,
  isDaNetwork,
  type AcsFilter,
  type Cip103Provider,
  type AcsSnapshot,
  type Cip103Wallet,
  type WalletReadRetryOptions,
} from './cip103';
import {
  acceptMintOfferCommand,
  cancelBurnRequestCommand,
  createDaTransferPreapprovalCommand,
  createAmuletTransferPreapprovalProposalCommand,
  ownerExpireLockCommand,
  MAX_PREAPPROVAL_INSTRUMENTS,
  rejectMintOfferCommand,
  requestBurnCommand,
  transferCommand,
  transferInstructionCommand,
  transferInstructionV2Command,
  withdrawTransferPreapprovalCommand,
  type TransferInstructionAction,
  type TransferSpec,
} from './commands';
import {
  coveringPreapproval,
  isFromRegistry,
  parseAmuletTransferOffer,
  parseBurnRequest,
  parseMintOffer,
  parseTokenStandardTransferOffer,
  parseTransferOffer,
  parseTransferPreapproval,
  partyMayAct,
  type BurnRequest,
  type MintOffer,
  type TransferOffer,
  type TransferOfferRegistry,
  type TransferPreapproval,
} from './contracts';
import {
  createDaUtilitiesClient,
  DA_BURN_FACTORY_TEMPLATES,
  DA_TRANSFER_FACTORY_TEMPLATES,
  factoryTemplateError,
  type DaNetwork,
  type DaRegistryOptions,
  type DaUtilitiesClient,
  type TransferFactory,
  type TransferKind,
} from './da-utilities/client';
import { awaitWithAbort, throwIfAborted } from './abort';
import { AMULET_INSTRUMENT_ID, AMULET_TEMPLATES } from './amulet/constants';
import {
  AMULET_REGISTRY_NAME,
  AMULET_REGISTRY_REQUEST_TIMEOUT_MS,
  createAmuletRegistry,
  type AmuletRegistry,
  type CantonCoinOptions,
} from './amulet/registry';
import {
  isWalletReadError,
  isWalletSubmitError,
  RegistryResponseError,
  WalletError,
  WalletSubmitError,
} from './errors';
import { HOLDING_V1_INTERFACE_ID, HOLDING_V2_INTERFACE_ID, interfaceViewValue } from './holding-view';
import {
  createTokenRegistries,
  TOKEN_STANDARD_INTERFACES,
  type RegistryInstrument,
  type TokenRegistry,
  type TokenRegistryOptions,
  type TokenStandardInterface,
  type TransferInstructionStandard,
} from './token-registry';
import {
  instrumentBalances,
  instrumentKey,
  isCantonCoin,
  parseHolding,
  selectHoldings,
  type ConfiguredRegistries,
  type Holding,
  type InstrumentBalance,
  type InstrumentMetadata,
} from './holdings';
import { formatDecimalUnits } from './decimal';
import { sameInstrument } from './instrument';
import { isRecord } from './json';
import { isTemplate, requireQualifiedName } from './templates';
import { expiredUnclaimedLocks, isTransferOfferExpired, lockedInExpiredOffers, unitsByInstrument } from './tokens';
import { DA_REGISTRY_TEMPLATES } from '../da-registry/templates';
import {
  TOKEN_STANDARD_V1_REASON_META_KEY,
  TOKEN_STANDARD_V1_TRANSFER_INSTRUCTION_INTERFACE_ID,
} from '../utils/token-standard/v1/constants';
import { TOKEN_STANDARD_V2_TRANSFER_INSTRUCTION_INTERFACE_ID } from '../utils/token-standard/v2/constants';
import type { ActiveContract, InstrumentId, SubmitResult, WalletSubmission } from './types';

const SECOND_MS = 1000;
const DAY_MS = 24 * 60 * 60 * SECOND_MS;

/** Transfers: `executeBefore` defaults to now + 24 h, a common wallet default. */
const TRANSFER_TTL_MS = DAY_MS;
/** Burn requests: `executeBefore` defaults to now + 7 days, giving the registrar a week to accept or reject. */
const BURN_TTL_MS = 7 * DAY_MS;
/**
 * `requestedAt` = now − 60 s for transfers and burn requests: registries require it in the past by ledger time, and the
 * client's clock can run ahead of the participant's.
 */
const REQUESTED_AT_SKEW_MS = 60 * SECOND_MS;
/** A burn reference: no personal data (DA's operator and the registrar see it). */
export const BURN_REFERENCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
/** The reason a rejected mint offer gives the registrar: fixed, so nothing personal reaches the ledger. */
export const MINT_OFFER_REJECT_REASON = 'Rejected by the holder';

/** The number of random base-36 digits that end a burn reference. */
const BURN_REFERENCE_SUFFIX_DIGITS = 6;
/** 7 × 36: random bytes at or above it are drawn again, so every base-36 digit is equally likely. */
const UNBIASED_BYTE_LIMIT = 252;

/** `count` uniformly distributed base-36 digits from the Web Crypto API. Not a secret: only unique. */
function randomBase36(count: number): string {
  const bytes = new Uint8Array(16);
  let digits = '';
  while (digits.length < count) {
    for (const byte of globalThis.crypto.getRandomValues(bytes)) {
      if (byte < UNBIASED_BYTE_LIMIT && digits.length < count) digits += (byte % 36).toString(36);
    }
  }
  return digits;
}

/**
 * A burn reference with no personal data: `holder-burn-<UTC yyyymmddThhmmssZ>-<6 random base-36 digits>` (DA's operator
 * and the registrar see it). Never `redeem-…`, a prefix a transfer agent may reserve for the redemptions it files
 * itself. `requestBurn` uses one when no `reference` is given.
 */
export function newBurnReference(now: Date): string {
  const stamp = new Date(requireTime(now, 'now')).toISOString().replace(/[-:]|\.\d+/g, '');
  return `holder-burn-${stamp}-${randomBase36(BURN_REFERENCE_SUFFIX_DIGITS)}`;
}

export interface WalletOptions {
  /** Any CIP-0103 (Canton dApp API) provider, already connected as `partyId`. */
  readonly provider: Cip103Provider;
  /** The party every action reads and acts as. */
  readonly partyId: string;
  /** The DA network the provider's ledger is on; selects DA's Utilities API. */
  readonly network: DaNetwork;
  readonly registry?: DaRegistryOptions;
  /**
   * Canton Coin, on by default: the party's Canton Coin holdings and Canton Coin transfer offers are listed with its
   * other tokens and DA's offers. The DSO party is `dsoParty` when pinned, else the `adminId` of the Canton Coin
   * registry (`registryUrl`, SV-1's Scan of `network` by default), asked only when the party has Canton Coin. While
   * neither confirms it (Scan down or slow), no Canton Coin is listed and `WalletState.cantonCoinUnavailable` is true.
   * `false`: no Canton Coin is read and the registry is never asked.
   */
  readonly cantonCoin?: CantonCoinOptions | false;
  /**
   * Token-standard registries beside DA's and Canton Coin's, each given by URL and admin party: their holdings (read
   * through `HoldingV2`, else `HoldingV1`) and their transfer instructions (V2, else V1; mint offers included) are
   * listed, and the offers can be accepted, rejected or withdrawn through the registry's own choice contexts (through
   * V1 whenever the contract implements it). A contract counts only when its instrument admin is one of these
   * registries and that admin (and the registry's `requiredSignatories`) signed it; nothing else is trusted. The admin
   * is pinned: each registry's `adminId` is checked against it before any choice context is used (fail closed). Tokens
   * of these registries are not transferred or burnt through this wallet. Only the interfaces the registries name
   * (`TokenRegistryOptions.interfaces`, and their `extraInterfaceIds`, whose raw views are passed on) are read, and an
   * interface whose package the participant does not have is left out of a read, so the rest of the state still loads.
   */
  readonly registries?: readonly TokenRegistryOptions[];
  /**
   * Whether the wallet session this wallet belongs to is still live. Once it answers false, every write is refused with
   * `invalid-input` before its first read, and again right before the wallet signs, so nothing is submitted: the
   * provider may now be signed in to another account. Reads are not limited. Default: always live.
   */
  readonly isActive?: () => boolean;
  /**
   * How long a write waits for the wallet to answer one submission, in milliseconds: 6 minutes by default
   * (`DEFAULT_SUBMIT_TIMEOUT_MS`, a minute past Loop's own 5-minute transaction timeout). A wallet may drop a prompt
   * nobody answered without ever answering the request; past the deadline the write rejects with a `WalletSubmitError`
   * of outcome `unknown` and category `timeout` (`describeWalletError` kind `outcome-unknown`), so the next write can
   * start. The wallet may still have submitted it: check the ledger (a burn request by its `burnReference`) before
   * trying again. Until the wallet answers it, a write that would submit is refused with `busy` and sends nothing (a
   * wallet that takes one transaction at a time, like Loop, would refuse it anyway), for at most another
   * `submitTimeoutMs`. A whole number from 1 to 2^31 - 1, else `createWallet` throws a `TypeError`.
   */
  readonly submitTimeoutMs?: number;
}

/** The store's and the tests' hooks beside {@link WalletOptions}; not part of the public options. */
export interface WalletInternalOptions extends WalletOptions {
  /**
   * Called when the wallet answers a submission after `submitTimeoutMs`, once `loadState` no longer shares a snapshot
   * started before: it may have committed since.
   */
  readonly onLateSettle?: () => void;
  /** Defaults to the system clock. */
  readonly now?: () => Date;
  /** How reads back off when the wallet rate-limits them. */
  readonly readRetry?: WalletReadRetryOptions;
}

/**
 * Per-call options of a wallet action.
 *
 * `signal` cancels the action: once it aborts, the call rejects with an `AbortError` (`describeWalletError` kind
 * `cancelled`), its registry requests get the signal, and nothing is submitted. A write checks the signal for the last
 * time right before it hands the transaction to the wallet; from then on it runs to its outcome (CIP-0103 has no
 * cancellation, and a submission must never be left half-known), so a late abort is ignored. The wallet's answer is
 * awaited for at most `WalletOptions.submitTimeoutMs`.
 */
export interface WalletCallOptions {
  readonly signal?: AbortSignal;
}

/** DA's and Canton Coin's pending transfers alike (`TransferOffer.registry` tells them apart). */
export interface TransferOffers {
  /** Offers to the wallet party, which it can accept or reject. */
  readonly incoming: TransferOffer[];
  /** The wallet party's own offers, which it can withdraw. */
  readonly outgoing: TransferOffer[];
}

/** Everything a wallet page shows, read as one snapshot of the ledger. */
export interface WalletState {
  /** The ledger offset every list was read at. */
  readonly offset: number;
  /** The wallet party's holdings (DA Registry holdings and Canton Coin, see `Holding.source`), locked ones included. */
  readonly holdings: Holding[];
  /** `holdings` summed per instrument (unlocked and locked apart), sorted by instrument id then admin. */
  readonly balances: InstrumentBalance[];
  readonly transferOffers: TransferOffers;
  /** Mint offers to the wallet party. */
  readonly mintOffers: MintOffer[];
  /** The wallet party's open burn requests (pending redemptions). */
  readonly burnRequests: BurnRequest[];
  /** The wallet party's transfer preapprovals. */
  readonly transferPreapprovals: TransferPreapproval[];
  /**
   * True when the party has Canton Coin (holdings or transfer offers) but its DSO party could not be confirmed (the
   * Canton Coin registry failed, timed out or is backing off after a failure, and no `cantonCoin.dsoParty` is pinned):
   * `holdings`, `balances` and `transferOffers` then leave all Canton Coin out, and everything else is complete. Load
   * again to retry. The wallet always sets it (false otherwise); optional so a state built without it still
   * type-checks.
   */
  readonly cantonCoinUnavailable?: boolean;
  /**
   * The configured registries' interfaces this state was read without, because the participant refused a read naming
   * them (it does not have their package): a token-standard interface by its name (`holding-v2`, see
   * {@link TokenStandardInterface}), an extra one (`TokenRegistryOptions.extraInterfaceIds`) by its id as configured.
   * What the registries hold through a standard one is missing from `holdings`, `balances` and `transferOffers`; an
   * extra one's views are missing from `interfaceViews`. All of them are named when the refusal did not say which.
   * Empty when every interface was read (and without `registries`). Load again once the packages are on the
   * participant. The wallet always sets it; optional so a state built without it still type-checks.
   */
  readonly registryInterfacesUnavailable?: string[];
}

export interface TransferRequest {
  readonly receiver: string;
  readonly instrumentId: InstrumentId;
  /** Positive decimal, at most 10 places. */
  readonly amount: string;
  /** Shown to the receiver as the transfer's reason (`splice.lfdecentralizedtrust.org/reason`). */
  readonly memo?: string;
  /**
   * Refuse (`preapproval-required`, at plan time, before anything is signed) unless the registry runs the transfer
   * direct, so no offer is ever created.
   */
  readonly requirePreapproval?: boolean;
  /** Offer acceptance deadline; defaults to now + 24 h at submission; must be in the future. */
  readonly executeBefore?: Date;
}

export interface TransferResult extends SubmitResult {
  readonly kind: TransferKind;
}

/**
 * A planned transfer, to show the user how the registry will run it before they confirm. `submit` sends exactly the
 * planned request; when the registry now answers another kind (a preapproval expired or appeared in between), it is
 * refused with `kind-changed` before signing.
 */
export interface TransferPlan {
  /** How the registry would run the transfer when it was planned. */
  readonly kind: TransferKind;
  /** A sentence explaining `kind` to the user. */
  readonly description: string;
  /** The party the transfer is from. */
  readonly partyId: string;
  /** The request as planned (a frozen copy). */
  readonly request: Readonly<TransferRequest>;
  /** Run the transfer (a write: one at a time, see `Wallet`). */
  submit(options?: WalletCallOptions): Promise<TransferResult>;
  /**
   * Build the submission `submit` would send now, without submitting it: the same fresh holding read and registry call,
   * refused with `kind-changed` the same way. For a caller that signs and submits elsewhere.
   */
  prepare(options?: WalletCallOptions): Promise<WalletSubmission>;
}

export interface BurnRequestOptions {
  readonly instrumentId: InstrumentId;
  readonly amount: string;
  /** Matches {@link BURN_REFERENCE_PATTERN}; never personal data. Defaults to a generated `holder-burn-…` reference. */
  readonly reference?: string;
  /** Defaults to now + 7 days. */
  readonly executeBefore?: Date;
}

/** A filed burn request: the submission, and the reference it was filed with (the given one or a generated one). */
export interface BurnRequestResult extends SubmitResult {
  readonly reference: string;
}

/** One expired offer withdrawn: its submission, the offer and the amount it offered. */
export interface WithdrawnOffer extends SubmitResult {
  readonly transferOfferCid: string;
  readonly amount: string;
  /** The registry that validated the offer: `'amulet'` for Canton Coin (its DSO confirmed by Scan), else `'da'`. */
  readonly registry: TransferOfferRegistry;
}

/** One expired Canton Coin lock released (`LockedAmulet_OwnerExpireLockV2`): its submission, the holding and amount. */
export interface ReleasedLock extends SubmitResult {
  readonly lockedHoldingCid: string;
  readonly amount: string;
}

/**
 * What `reclaimLockedTokens` (or `withdrawExpiredTransferOffers`, whose `released` is always empty) did, in the order
 * it did. When a submission after the first fails, or the call's `signal` aborts between submissions, the call resolves
 * (it does not throw) with what already committed, the failure in `failed`, and the contract ids it did not get to in
 * `notAttempted`; a failure before anything committed is thrown as usual.
 */
export interface WithdrawExpiredResult {
  readonly withdrawn: readonly WithdrawnOffer[];
  readonly released: readonly ReleasedLock[];
  /**
   * The submission that failed after others committed: the offer or locked holding it was for, and the error as thrown
   * (pass it to `describeWalletError`; an `outcome-unknown` one may have committed).
   */
  readonly failed?: { readonly contractId: string; readonly error: unknown };
  /** Offers and locked holdings not submitted because of `failed`, in the order they would have been. */
  readonly notAttempted: readonly string[];
}

/** {@link WithdrawExpiredResult} under the name of the call that usually returns it. */
export type ReclaimLockedTokensResult = WithdrawExpiredResult;

export interface TransferPreapprovalOptions {
  readonly instrumentAdmin: string;
  /**
   * Up to 10 instrument ids of the admin; empty or omitted: every instrument of the admin. For Canton Coin, empty or
   * `['Amulet']`.
   */
  readonly instrumentIds?: readonly string[];
  /**
   * Canton Coin only (required for it, refused otherwise): the party asked to accept the preapproval and pay its fee.
   * The caller chooses it; the SDK names no validator. Usually the operator of the validator that hosts the wallet
   * party (a validator accepts such a request automatically for a party its participant hosts). The wallet only files
   * the request (`TransferPreapprovalProposal`); transfers complete at once from when the provider accepts it.
   */
  readonly provider?: string;
}

/**
 * A holder action {@link Wallet.prepare} builds, named and shaped as the `Wallet` method (and `WalletStore` action) that
 * submits it. `transfer` is `planTransfer` followed by `submit`. The multi-submission actions
 * (`withdrawExpiredTransferOffers`, `reclaimLockedTokens`) have no single submission to prepare; `releaseExpiredLock`
 * is one step of `reclaimLockedTokens`: one of the party's own expired Canton Coin locks that no active offer names,
 * released by its owner (`LockedAmulet_OwnerExpireLockV2`).
 */
export type WalletPrepareAction =
  | { readonly type: 'transfer'; readonly request: TransferRequest }
  | {
      readonly type: 'acceptTransferOffer' | 'rejectTransferOffer' | 'withdrawTransferOffer';
      readonly transferOfferCid: string;
    }
  | { readonly type: 'acceptMintOffer' | 'rejectMintOffer'; readonly mintOfferCid: string }
  | ({ readonly type: 'requestBurn' } & BurnRequestOptions)
  | { readonly type: 'cancelBurnRequest'; readonly burnRequestCid: string }
  | ({ readonly type: 'createTransferPreapproval' } & TransferPreapprovalOptions)
  | { readonly type: 'removeTransferPreapproval'; readonly preapprovalCid: string }
  | { readonly type: 'releaseExpiredLock'; readonly lockedHoldingCid: string };

/**
 * A wallet party's DA Utility Registry token actions through a CIP-0103 provider.
 *
 * One write at a time: a write started while another is in progress (from its first read to its submission's outcome)
 * is refused at once with `busy`, so two writes never pick the same holdings. `loadState` and `planTransfer` are reads
 * and are not limited.
 */
export interface Wallet {
  readonly partyId: string;
  readonly network: DaNetwork;
  /**
   * One ledger snapshot: holdings and balances, transfer offers (incoming and outgoing), mint offers, burn requests and
   * transfer preapprovals (one ledger-end call and one ACS read). Calls made while a snapshot is in flight share it,
   * unless a write settled since it started.
   */
  loadState(options?: WalletCallOptions): Promise<WalletState>;
  /** How the registry would run a transfer, kept to submit once the user confirmed it (see {@link TransferPlan}). */
  planTransfer(request: TransferRequest, options?: WalletCallOptions): Promise<TransferPlan>;
  acceptTransferOffer(transferOfferCid: string, options?: WalletCallOptions): Promise<SubmitResult>;
  rejectTransferOffer(transferOfferCid: string, options?: WalletCallOptions): Promise<SubmitResult>;
  /** Withdraw one of the party's own transfer offers, which unlocks its tokens (also after the offer expired). */
  withdrawTransferOffer(transferOfferCid: string, options?: WalletCallOptions): Promise<SubmitResult>;
  /**
   * Withdraw all of the party's own expired transfer offers of one token (`TransferOffer.expired`), so the tokens they
   * keep locked (`InstrumentBalance.lockedInExpiredOffers`) are unlocked: one `TransferInstruction_Withdraw` per offer,
   * each as `withdrawTransferOffer` sends it, through the offer's own registry. Refused with `not-found` when there is
   * none. Stops at the first failure: thrown when nothing was withdrawn yet, else reported in the result's `failed`
   * (see {@link WithdrawExpiredResult}).
   */
  withdrawExpiredTransferOffers(
    instrumentId: InstrumentId,
    options?: WalletCallOptions
  ): Promise<WithdrawExpiredResult>;
  /**
   * Unlock everything of one token that no longer needs to be locked: first withdraw the party's expired outgoing
   * offers (as `withdrawExpiredTransferOffers`), then, for Canton Coin, release each of the party's own expired locks
   * that no active offer names (`LockedAmulet_OwnerExpireLockV2`, which Splice lets the owner alone run once the lock
   * expired), one submission each. `WalletToken.canReclaim` says whether there is anything to do; refused with
   * `not-found` when there is nothing. Failures as `withdrawExpiredTransferOffers`.
   */
  reclaimLockedTokens(instrumentId: InstrumentId, options?: WalletCallOptions): Promise<ReclaimLockedTokensResult>;
  acceptMintOffer(mintOfferCid: string, options?: WalletCallOptions): Promise<SubmitResult>;
  /** Reject a mint offer; the registrar sees {@link MINT_OFFER_REJECT_REASON}. */
  rejectMintOffer(mintOfferCid: string, options?: WalletCallOptions): Promise<SubmitResult>;
  /**
   * File a burn (redemption) request; DA locks the amount until the registrar accepts or rejects it, or the holder
   * cancels it. Resolves with the reference it was filed with. If the submission fails, the `WalletSubmitError` carries
   * that reference too (`burnReference`, and in its message): after an `unknown` outcome, find the burn request by it
   * before filing another, or the amount may be locked twice.
   */
  requestBurn(burn: BurnRequestOptions, options?: WalletCallOptions): Promise<BurnRequestResult>;
  /** Cancel one of the party's open burn requests; DA unlocks the amount. */
  cancelBurnRequest(burnRequestCid: string, options?: WalletCallOptions): Promise<SubmitResult>;
  /**
   * Create the party's transfer preapproval for an instrument admin, so transfers of those instruments to the party
   * complete at once. Refused with `already-exists` when one of the party's preapprovals already covers them.
   */
  createTransferPreapproval(
    preapproval: TransferPreapprovalOptions,
    options?: WalletCallOptions
  ): Promise<SubmitResult>;
  /** Withdraw one of the party's transfer preapprovals. */
  removeTransferPreapproval(preapprovalCid: string, options?: WalletCallOptions): Promise<SubmitResult>;
  /**
   * Build the submission an action would send, without submitting it: the same fresh reads, registry calls and refusals
   * as the method that submits it, stopping right before the wallet would sign. For a caller that signs and submits
   * elsewhere (acting as `partyId` only). A read: not limited to one at a time, and a later submission must still be
   * checked by whoever submits it. Refused like a write once the session ended (`isActive`). `requestBurn` without a
   * `reference` generates one, which the command carries.
   */
  prepare(action: WalletPrepareAction, options?: WalletCallOptions): Promise<WalletSubmission>;
}

/** A sentence explaining how the registry runs a transfer of each kind. */
const TRANSFER_KIND_DESCRIPTIONS: Readonly<Record<TransferKind, string>> = {
  direct: 'Direct: the receiver pre-approved this instrument, so the tokens move at once.',
  offer:
    'Offer: the receiver must accept it before it expires. Your tokens stay locked until it is accepted, rejected by the receiver or withdrawn by you; expiry only stops acceptance and does not unlock them.',
  self: 'Self-transfer: the receiver is this wallet; the holdings are merged or split.',
};

/** The DA templates a state snapshot reads. */
const DA_STATE_TEMPLATES: readonly AcsFilter[] = [
  DA_REGISTRY_TEMPLATES.holding,
  DA_REGISTRY_TEMPLATES.transferOffer,
  DA_REGISTRY_TEMPLATES.mintOffer,
  DA_REGISTRY_TEMPLATES.burnRequest,
  DA_REGISTRY_TEMPLATES.transferPreapproval,
];

/** Canton Coin's holdings, read through the `HoldingV1` view (the interface filter matches DA's `Holding` too). */
const CANTON_COIN_HOLDING_FILTERS: readonly AcsFilter[] = [
  { interfaceId: HOLDING_V1_INTERFACE_ID, includeInterfaceView: true },
];

/**
 * Every filter a state snapshot reads with Canton Coin on, in one cumulative filter: `HoldingV1` with its view (it
 * matches Canton Coin's `Amulet` and `LockedAmulet`, and DA's `Holding` again, which the ledger returns once), the DA
 * templates, and Canton Coin's transfer instructions.
 */
const CANTON_COIN_STATE_FILTERS: readonly AcsFilter[] = [
  ...CANTON_COIN_HOLDING_FILTERS,
  ...DA_STATE_TEMPLATES,
  AMULET_TEMPLATES.transferInstruction,
];

/**
 * The interface (with its view) each token-standard interface of a configured registry is read through: holdings
 * (`HoldingV2`, and `HoldingV1` for a registry that implements only CIP-56) and transfer instructions (V2 and V1).
 * Which contracts count is decided per contract (`parseHolding`, `tokenStandardOffers`).
 */
const TOKEN_STANDARD_INTERFACE_FILTERS: Readonly<Record<TokenStandardInterface, AcsFilter>> = {
  'holding-v2': { interfaceId: HOLDING_V2_INTERFACE_ID, includeInterfaceView: true },
  'holding-v1': { interfaceId: HOLDING_V1_INTERFACE_ID, includeInterfaceView: true },
  'transfer-instruction-v2': {
    interfaceId: TOKEN_STANDARD_V2_TRANSFER_INSTRUCTION_INTERFACE_ID,
    includeInterfaceView: true,
  },
  'transfer-instruction-v1': {
    interfaceId: TOKEN_STANDARD_V1_TRANSFER_INSTRUCTION_INTERFACE_ID,
    includeInterfaceView: true,
  },
};

/**
 * How `WalletState.registryInterfacesUnavailable` names the interface a filter reads: a token-standard interface of
 * {@link TOKEN_STANDARD_INTERFACE_FILTERS} by its name, an extra interface by its id.
 */
function filterInterfaceName(filter: AcsFilter): string {
  const standard = TOKEN_STANDARD_INTERFACES.find((entry) => TOKEN_STANDARD_INTERFACE_FILTERS[entry] === filter);
  return standard ?? (typeof filter === 'string' ? filter : filter.interfaceId);
}

/** The transfer instruction interfaces, for a read of offers only. */
const TOKEN_STANDARD_OFFER_INTERFACES: readonly TokenStandardInterface[] = [
  'transfer-instruction-v2',
  'transfer-instruction-v1',
];

/** The holding interfaces, to tell a configured registry's token apart before refusing its transfer or burn. */
const TOKEN_STANDARD_HOLDING_INTERFACES: readonly TokenStandardInterface[] = ['holding-v2', 'holding-v1'];

/**
 * The Canton errors a participant answers a read with when a filter names a package or interface it does not have. The
 * wallet then reads again without the configured registries' filters the error names (all of them when it names none),
 * so a participant without one registry interface still loads the rest of the state; the state names the interfaces
 * left out (`WalletState.registryInterfacesUnavailable`).
 */
const UNRESOLVED_FILTER_ERRORS: ReadonlySet<string> = new Set([
  'PACKAGE_NAMES_NOT_FOUND',
  'TEMPLATES_OR_INTERFACES_NOT_FOUND',
]);

/** How much of a refusal's text is searched for the filters it names. */
const UNRESOLVED_FILTER_TEXT_CHARS = 16384;

/** A refusal's message and data as text, bounded; never throws. */
function refusalText(error: unknown): string {
  const parts: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value === 'string') {
      parts.push(value);
      return;
    }
    if (value === undefined) return;
    try {
      parts.push(JSON.stringify(value));
    } catch {
      // Unserializable data names nothing.
    }
  };
  if (error instanceof Error) add(error.message);
  const cause = isRecord(error) ? error['cause'] : undefined;
  if (isRecord(cause)) {
    if (typeof cause['message'] === 'string') add(cause['message']);
    add(cause['data']);
  }
  return parts.join('\n').slice(0, UNRESOLVED_FILTER_TEXT_CHARS);
}

/**
 * The text of a read refused because a filter names a package or interface the participant does not have, or undefined
 * for any other failure.
 */
function unresolvedFilterRefusal(error: unknown): string | undefined {
  if (!isWalletReadError(error)) return undefined;
  const id = error.cantonErrorId;
  return id !== undefined && UNRESOLVED_FILTER_ERRORS.has(id) ? refusalText(error) : undefined;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether a refusal's `text` names `filter`'s interface: its id, its package (name or id) as a whole word, or its
 * `Module:Entity` part as a whole name (a refusal that names the interface by the other id form).
 */
function refusalNames(text: string, filter: AcsFilter): boolean {
  const id = typeof filter === 'string' ? filter : filter.interfaceId;
  if (text.includes(id) || text.includes(id.replace(/^#/, ''))) return true;
  const parts = /^#?([^:]+):(.+)$/.exec(id);
  if (parts === null) return false;
  const [, packageName = '', qualifiedName = ''] = parts;
  return (
    new RegExp(`(^|[^\\w-])${escapeRegExp(packageName)}($|[^\\w-])`).test(text) ||
    new RegExp(`(^|[^\\w.-])${escapeRegExp(qualifiedName)}($|[^\\w.-])`).test(text)
  );
}

/** `filters` without repeats (an interface filter asked twice, by the same id and view flag). */
function uniqueFilters(filters: readonly AcsFilter[]): AcsFilter[] {
  const seen = new Set<string>();
  return filters.filter((filter) => {
    const key = typeof filter === 'string' ? filter : `${filter.interfaceId}+${filter.includeInterfaceView === true}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Canton Coin's holding templates. */
const CANTON_COIN_HOLDING_TEMPLATES: readonly string[] = [AMULET_TEMPLATES.amulet, AMULET_TEMPLATES.lockedAmulet];
/** Canton Coin contracts whose DSO must be confirmed before they are listed. */
const CANTON_COIN_TEMPLATES: readonly string[] = [
  ...CANTON_COIN_HOLDING_TEMPLATES,
  AMULET_TEMPLATES.transferInstruction,
];

/** `Module:Entity` of the only transfer factory a Canton Coin transfer runs through, whatever its kind. */
const AMULET_TRANSFER_FACTORY_TEMPLATES: readonly string[] = [
  requireQualifiedName(AMULET_TEMPLATES.externalPartyAmuletRules),
];

/** A party field of a create argument, for a message: the party id, or `an unknown party` for anything else. */
const partyText = (value: unknown): string => (typeof value === 'string' ? value : 'an unknown party');

/** Whether any of `contracts` is of one of `templateIds`. */
const anyOf = (contracts: readonly ActiveContract[], templateIds: readonly string[]): boolean =>
  contracts.some((contract) => templateIds.some((templateId) => isTemplate(contract, templateId)));

function requireNonEmpty(value: string, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new WalletError('invalid-input', `${field} is required`);
  }
  return value;
}

/** Milliseconds of a caller's `Date`; `invalid-input` for an invalid one (NaN), which `toISOString` would throw on. */
function requireTime(date: Date, field: string): number {
  const ms = date instanceof Date ? date.getTime() : Number.NaN;
  if (!Number.isFinite(ms)) {
    throw new WalletError('invalid-input', `${field} is not a valid time`);
  }
  return ms;
}

/** ISO-8601 of a time in milliseconds; `invalid-input` when it is outside the `Date` range. */
function isoTime(ms: number, field: string): string {
  return new Date(requireTime(new Date(ms), field)).toISOString();
}

function requireInstrumentId(instrumentId: InstrumentId): InstrumentId {
  return {
    admin: requireNonEmpty(instrumentId.admin, 'instrumentId.admin'),
    id: requireNonEmpty(instrumentId.id, 'instrumentId.id'),
  };
}

/** A deadline after `at`: the given one, else `at + defaultMs`; `invalid-input` when it is not in the future. */
function deadline(executeBefore: Date | undefined, at: number, defaultMs: number): string {
  const ms = executeBefore === undefined ? at + defaultMs : requireTime(executeBefore, 'executeBefore');
  if (ms <= at) throw new WalletError('invalid-input', 'executeBefore must be in the future');
  return isoTime(ms, 'executeBefore');
}

/** The `TransferInstruction` versions a token-standard offer implements (`standards`, else its one `standard`). */
function implementedStandards(offer: TransferOffer): readonly TransferInstructionStandard[] {
  return offer.standards ?? [offer.standard ?? 'v1'];
}

/**
 * The `TransferInstruction` version the wallet exercises `action` through on a token-standard offer: V1 whenever the
 * contract implements it, so a holder only ever needs the CIP-56 V1 choices its signing policy already allows, and V2
 * for a contract that implements V2 alone. A mint offer is withdrawn through V2: its V1 view names the stub party as
 * sender, so a V1 withdrawal would be refused on the ledger (one without V2 is refused before this).
 */
function answerStandard(offer: TransferOffer, action: TransferInstructionAction): TransferInstructionStandard {
  if (offer.mint === true && action === 'withdraw') return 'v2';
  return implementedStandards(offer).includes('v1') ? 'v1' : 'v2';
}

/** The DA Registry token actions of `options.partyId` through `options.provider`. */
export function createWallet(options: WalletOptions): Wallet {
  const {
    provider,
    isActive,
    now: clock = () => new Date(),
    readRetry,
    onLateSettle,
  } = options as WalletInternalOptions;
  const partyId = requireNonEmpty(options.partyId, 'partyId');
  const { network } = options;
  if (!isDaNetwork(network)) throw new TypeError('createWallet: network must be devnet or mainnet');
  const submitTimeoutMs =
    options.submitTimeoutMs === undefined
      ? undefined
      : requireSubmitTimeoutMs(options.submitTimeoutMs, 'createWallet: submitTimeoutMs');
  const registry: DaUtilitiesClient = createDaUtilitiesClient(network, options.registry);
  const now = (): number => requireTime(clock(), 'now()');
  /** Canton Coin's registry: the one DSO resolution holdings and offers share; null with `cantonCoin: false`. */
  const cantonCoin: AmuletRegistry | null =
    options.cantonCoin === false ? null : createAmuletRegistry(network, options.cantonCoin, { now });
  /** The configured token-standard registries, by admin party; empty without `registries`. */
  const tokenRegistries: ReadonlyMap<string, TokenRegistry> = createTokenRegistries(options.registries, { now });
  const configured: ConfiguredRegistries = {
    trusts: (admin, contract) => tokenRegistries.get(admin)?.trusts(contract) === true,
  };
  const hasTokenRegistries = tokenRegistries.size > 0;
  /** The interfaces any configured registry is read through; none without `registries`. */
  const readInterfaces = new Set([...tokenRegistries.values()].flatMap((entry) => entry.interfaces));
  /** The filters of `interfaces` that a configured registry is read through. */
  const tokenStandardFilters = (interfaces: readonly TokenStandardInterface[]): readonly AcsFilter[] =>
    interfaces.filter((entry) => readInterfaces.has(entry)).map((entry) => TOKEN_STANDARD_INTERFACE_FILTERS[entry]);
  const stateTemplates = cantonCoin === null ? DA_STATE_TEMPLATES : CANTON_COIN_STATE_FILTERS;
  /** The configured registries' filters of a state snapshot; empty without `registries`. */
  const tokenStandardStateFilters = tokenStandardFilters(TOKEN_STANDARD_INTERFACES);
  /**
   * The registries' extra interfaces (with their views), read in a state snapshot beside the standard ones, each once;
   * empty when no registry names any, so the snapshot reads exactly the standard filters.
   */
  const extraInterfaceFilters: readonly AcsFilter[] = uniqueFilters(
    [...tokenRegistries.values()].flatMap((entry) =>
      entry.extraInterfaceIds.map((interfaceId) => ({ interfaceId, includeInterfaceView: true }))
    )
  );
  const offerTemplates =
    cantonCoin === null
      ? [DA_REGISTRY_TEMPLATES.transferOffer]
      : [DA_REGISTRY_TEMPLATES.transferOffer, AMULET_TEMPLATES.transferInstruction];
  /** The configured registries' transfer instruction filters, for an answer to an offer; empty without `registries`. */
  const tokenStandardOfferFilters = tokenStandardFilters(TOKEN_STANDARD_OFFER_INTERFACES);

  /** Refuse a write once the wallet session this wallet belongs to ended (`isActive`). */
  function requireActive(): void {
    if (isActive !== undefined && !isActive()) {
      throw new WalletError(
        'invalid-input',
        'The wallet session this action was prepared in has ended (the wallet disconnected or switched accounts); nothing was submitted. Start the action again.'
      );
    }
  }

  // Bumped when a write settles: a snapshot started before then may predate the write, so later reads do not join it.
  // Also when a submission the wallet answered only after its deadline settles: it may have committed meanwhile.
  let writesSettled = 0;
  const ledger: Cip103Wallet = cip103Wallet(provider, partyId, {
    ...(readRetry !== undefined && { readRetry }),
    ...(submitTimeoutMs !== undefined && { submitTimeoutMs }),
    onLateSettle: () => {
      writesSettled += 1;
      onLateSettle?.();
    },
  });

  /** A ledger read; an aborted `signal` stops waiting for it (the wallet's read itself cannot be cancelled). */
  async function read(
    filter: AcsFilter | readonly AcsFilter[],
    signal: AbortSignal | undefined
  ): Promise<ActiveContract[]> {
    const filters: readonly AcsFilter[] = Array.isArray(filter) ? filter : [filter as AcsFilter];
    return (await awaitWithAbort(async () => ledger.readActiveContracts(filters), signal)).contracts;
  }

  /**
   * One snapshot of `required` and the configured registries' `optional` filters. When the participant refuses the read
   * because a filter names a package or interface it does not have, it is read again without the optional filters the
   * refusal names (every optional filter when it names none), until it answers or no optional filter is left; any other
   * failure, or a refusal of the required filters alone, is thrown. Without optional filters this is one read, exactly
   * as before. `snapshot` is undefined when nothing is left to read (no required filter, and every optional one left
   * out); `omitted` are the optional filters left out, in the order given.
   */
  async function snapshotWithOptional(
    required: readonly AcsFilter[],
    optional: readonly AcsFilter[]
  ): Promise<{ readonly snapshot: AcsSnapshot | undefined; readonly omitted: readonly AcsFilter[] }> {
    const base = uniqueFilters(required);
    const keyOf = (entry: AcsFilter): string =>
      typeof entry === 'string' ? entry : `${entry.interfaceId}+${entry.includeInterfaceView === true}`;
    const baseKeys = new Set(base.map(keyOf));
    const wanted = uniqueFilters(optional).filter((entry) => !baseKeys.has(keyOf(entry)));
    let remaining = wanted;
    const omitted = (): readonly AcsFilter[] => wanted.filter((entry) => !remaining.includes(entry));
    for (;;) {
      const filters = [...base, ...remaining];
      if (filters.length === 0) return { snapshot: undefined, omitted: omitted() };
      try {
        return { snapshot: await ledger.readActiveContracts(filters), omitted: omitted() };
      } catch (error) {
        const refusal = remaining.length > 0 ? unresolvedFilterRefusal(error) : undefined;
        if (refusal === undefined) throw error;
        const named = remaining.filter((entry) => refusalNames(refusal, entry));
        remaining = named.length > 0 ? remaining.filter((entry) => !named.includes(entry)) : [];
      }
    }
  }

  /** The contracts of {@link snapshotWithOptional}; none when nothing is left to read. */
  async function readWithOptional(
    required: readonly AcsFilter[],
    optional: readonly AcsFilter[],
    signal: AbortSignal | undefined
  ): Promise<ActiveContract[]> {
    return (
      (await awaitWithAbort(async () => snapshotWithOptional(required, optional), signal)).snapshot?.contracts ?? []
    );
  }

  /** The party's DA holdings. DA's package is optional: a Splice-only participant refuses it, and holds none. */
  async function readDaHoldings(signal: AbortSignal | undefined): Promise<ReturnType<typeof daHoldingsIn>> {
    return daHoldingsIn(await readWithOptional([], [DA_REGISTRY_TEMPLATES.holding], signal));
  }

  async function submit(submission: WalletSubmission, signal: AbortSignal | undefined): Promise<SubmitResult> {
    // Checked again right before the wallet signs: a write's reads and registry calls await, and the session may end
    // (or the caller abort) meanwhile. Never after: a submission handed to the wallet runs to its outcome.
    throwIfAborted(signal);
    requireActive();
    return ledger.submit(submission);
  }

  // Checked and taken synchronously (before the first await), so a second write started in the same tick is refused
  // and two writes never select the same holdings.
  let busy = false;
  async function exclusive<T>(signal: AbortSignal | undefined, action: () => Promise<T>): Promise<T> {
    if (busy) {
      throw new WalletError('busy', 'Another wallet action is in progress; nothing was submitted');
    }
    throwIfAborted(signal);
    requireActive();
    busy = true;
    try {
      return await action();
    } finally {
      busy = false;
      writesSettled += 1;
    }
  }

  /**
   * Build a submission without submitting it: refused like a write before its first read and again once built (the
   * session may have ended, or the caller aborted, meanwhile), but not limited to one at a time.
   */
  async function prepared(
    signal: AbortSignal | undefined,
    build: () => Promise<WalletSubmission>
  ): Promise<WalletSubmission> {
    throwIfAborted(signal);
    requireActive();
    const submission = await build();
    throwIfAborted(signal);
    requireActive();
    return submission;
  }

  /**
   * The confirmed DSO party for the Canton Coin among `contracts`. The registry is asked only when there is Canton Coin
   * to check, so a party without any never calls it. `unavailable` when there is but the DSO cannot be confirmed: all
   * of it is then left out (fail closed, never every DSO's).
   */
  async function cantonCoinDso(
    contracts: readonly ActiveContract[],
    signal: AbortSignal | undefined,
    waitMs?: number
  ): Promise<{ readonly dso: string | undefined; readonly unavailable: boolean }> {
    if (cantonCoin === null || !anyOf(contracts, CANTON_COIN_TEMPLATES)) {
      return { dso: undefined, unavailable: false };
    }
    const dso = await cantonCoin.dsoParty(signal, waitMs);
    return { dso, unavailable: dso === undefined };
  }

  /**
   * The party's genuine holdings among `contracts`, each contract once. Canton Coin counts only when it is of the
   * confirmed `dso`; without one, none does.
   */
  function holdingsIn(contracts: readonly ActiveContract[], dso?: string): Holding[] {
    const seen = new Set<string>();
    return contracts.flatMap((contract) => {
      const holding = parseHolding(contract, hasTokenRegistries ? configured : undefined);
      if (holding?.owner !== partyId || seen.has(holding.contractId)) return [];
      if (isCantonCoin(holding) && (dso === undefined || holding.instrumentId.admin !== dso)) return [];
      seen.add(holding.contractId);
      return [holding];
    });
  }

  /**
   * The party's DA Registry holdings, for a DA transfer or burn (Canton Coin's are spent by `prepareAmuletTransfer`;
   * the configured registries' are read-only here).
   */
  const daHoldingsIn = (contracts: readonly ActiveContract[]): Holding[] =>
    holdingsIn(contracts).filter((holding) => (holding.source ?? 'da-registry') === 'da-registry');

  /**
   * The party's token-standard holding of this instrument, when its admin is a configured registry; else undefined.
   * Read only for a configured registry's admin. One party may administer DA Registry instruments too, so a refusal
   * goes by the instrument the party holds, never by its admin alone.
   */
  async function tokenStandardHoldingOf(
    instrumentId: InstrumentId,
    signal: AbortSignal | undefined
  ): Promise<Holding | undefined> {
    if (!tokenRegistries.has(instrumentId.admin)) return undefined;
    return holdingsIn(await readWithOptional([], tokenStandardFilters(TOKEN_STANDARD_HOLDING_INTERFACES), signal)).find(
      (holding) => holding.source === 'token-standard' && sameInstrument(holding.instrumentId, instrumentId)
    );
  }

  /**
   * Refuse a transfer of an instrument the party holds through a configured registry and not through DA: this wallet
   * does not transfer them. A DA Registry instrument of the same admin stays transferable.
   */
  async function refuseTokenStandardTransfer(
    instrumentId: InstrumentId,
    signal: AbortSignal | undefined
  ): Promise<void> {
    if (!tokenRegistries.has(instrumentId.admin)) return;
    // A DA instrument of the same admin goes to the DA path, decided from the DA holdings the transfer reads anyway,
    // so no interface read (which can also match Canton Coin's holdings and reach the list limit) is made for it.
    const daHoldings = await readDaHoldings(signal);
    if (daHoldings.some((holding) => sameInstrument(holding.instrumentId, instrumentId))) return;
    if ((await tokenStandardHoldingOf(instrumentId, signal)) === undefined) return;
    throw new WalletError(
      'invalid-input',
      `Tokens of ${tokenRegistries.get(instrumentId.admin)?.name ?? instrumentId.admin} cannot be transferred through this wallet yet; nothing was submitted`
    );
  }

  /**
   * Refuse a burn of an instrument the party holds through a configured registry and not through DA: this wallet burns
   * DA Registry instruments only. Checked once the party holds no DA holding of it, so a DA instrument of the same
   * admin stays burnable.
   */
  async function refuseTokenStandardBurn(
    instrumentId: InstrumentId,
    daHoldings: readonly Holding[],
    signal: AbortSignal | undefined
  ): Promise<void> {
    if (daHoldings.some((holding) => sameInstrument(holding.instrumentId, instrumentId))) return;
    if ((await tokenStandardHoldingOf(instrumentId, signal)) === undefined) return;
    throw new WalletError(
      'invalid-input',
      `Tokens of ${tokenRegistries.get(instrumentId.admin)?.name ?? instrumentId.admin} cannot be burned through this wallet; nothing was submitted`
    );
  }

  /**
   * Refuse a Canton Coin burn: Splice gives holders no CIP-56 burn for `Amulet` (it implements no `BurnMintFactory`).
   * Before any read when the instrument is the known DSO's `Amulet` (pinned, or already confirmed by the registry);
   * otherwise (`holdings` given) an `Amulet` the party holds no DA Registry holding of. A DA Registry instrument a
   * registrar named `Amulet` stays burnable.
   */
  function refuseCantonCoinBurn(instrumentId: InstrumentId, holdings?: readonly Holding[]): void {
    if (instrumentId.id !== AMULET_INSTRUMENT_ID) return;
    if (cantonCoin === null) return;
    const knownDso = cantonCoin.knownDsoParty();
    // A known DSO decides; otherwise, with the holdings read, an `Amulet` the party holds no DA Registry holding of.
    const isAmulet =
      knownDso !== undefined
        ? instrumentId.admin === knownDso
        : holdings !== undefined && !holdings.some((holding) => sameInstrument(holding.instrumentId, instrumentId));
    if (isAmulet) {
      throw new WalletError(
        'invalid-input',
        'Canton Coin (Amulet) cannot be burned: Splice gives holders no burn for it (Amulet implements no CIP-56 BurnMintFactory); nothing was submitted'
      );
    }
  }

  /** Why nothing was submitted while Canton Coin's DSO party cannot be confirmed. */
  const dsoUnconfirmed = (what: string): RegistryResponseError =>
    new RegistryResponseError(
      `${AMULET_REGISTRY_NAME} could not confirm Canton Coin's DSO party, so ${what} cannot be checked; nothing was submitted. Try again later, or pin cantonCoin.dsoParty.`
    );

  /**
   * The DSO party when `instrumentId` is Canton Coin, else undefined (a DA Registry instrument, which goes DA's way). A
   * known DSO decides before any read. Otherwise an `Amulet` the party holds through DA stays DA's, and anything else
   * named `Amulet` waits for the registry's whole first lookup: unconfirmed, it is refused (fail closed).
   */
  async function cantonCoinDsoOf(
    instrumentId: InstrumentId,
    signal: AbortSignal | undefined
  ): Promise<string | undefined> {
    if (cantonCoin === null || instrumentId.id !== AMULET_INSTRUMENT_ID) return undefined;
    const knownDso = cantonCoin.knownDsoParty();
    if (knownDso !== undefined) return instrumentId.admin === knownDso ? knownDso : undefined;
    const daHoldings = await readDaHoldings(signal);
    if (daHoldings.some((holding) => sameInstrument(holding.instrumentId, instrumentId))) return undefined;
    const dso = await cantonCoin.dsoParty(signal, AMULET_REGISTRY_REQUEST_TIMEOUT_MS);
    if (dso === undefined) throw dsoUnconfirmed(`whether ${instrumentId.admin}'s Amulet is Canton Coin`);
    return instrumentId.admin === dso ? dso : undefined;
  }

  /**
   * Refuse a DA transfer preapproval for Canton Coin's DSO: it would do nothing for Canton Coin, whose own preapproval
   * needs a `provider`. `dso` is the DSO party: pinned, or confirmed by Canton Coin's registry; undefined when neither
   * is known.
   */
  function refuseCantonCoinPreapproval(instrumentAdmin: string, dso: string | undefined): void {
    if (dso !== undefined && instrumentAdmin === dso) {
      throw new WalletError(
        'invalid-input',
        `${instrumentAdmin} is Canton Coin's DSO party: a DA transfer preapproval does nothing for Canton Coin. Pass provider (the party that accepts Canton Coin's preapproval and pays its fee, usually your validator's operator) to request one; nothing was submitted`
      );
    }
  }

  /** The registry contracts of `parse` among `contracts` that DA's registry made (see `isFromRegistry`). */
  function fromRegistry<T extends MintOffer | TransferOffer | BurnRequest>(
    contracts: readonly ActiveContract[],
    parse: (contract: ActiveContract) => T | null,
    operator: string
  ): T[] {
    return contracts.flatMap((contract) => {
      const parsed = parse(contract);
      return parsed !== null && isFromRegistry(parsed, contract.signatories, operator, registry.trustedProvidersOf)
        ? [parsed]
        : [];
    });
  }

  const ownMintOffers = (contracts: readonly ActiveContract[], operator: string): MintOffer[] =>
    fromRegistry(contracts, parseMintOffer, operator).filter((offer) => offer.holder === partyId);
  const ownBurnRequests = (contracts: readonly ActiveContract[], operator: string): BurnRequest[] =>
    fromRegistry(contracts, parseBurnRequest, operator).filter((request) => request.holder === partyId);
  /**
   * DA's transfer offers among `contracts` that DA's registry made, and Canton Coin's of the confirmed `dso` that the
   * DSO and their sender signed (none without one).
   */
  function transferOffers(contracts: readonly ActiveContract[], operator: string, dso?: string): TransferOffers {
    return byDirection([
      ...fromRegistry(contracts, parseTransferOffer, operator),
      ...amuletTransferOffers(contracts, dso),
      ...tokenStandardOffers(contracts),
    ]);
  }
  /**
   * The configured registries' transfer instructions among `contracts` (V2 view, else V1; DA's and Canton Coin's own
   * templates are read by their own rules): the instrument admin is a configured registry that `trusts` the contract
   * (it and the registry's required signatories signed it). Each contract once.
   */
  function tokenStandardOffers(contracts: readonly ActiveContract[]): TransferOffer[] {
    if (!hasTokenRegistries) return [];
    const seen = new Set<string>();
    return contracts.flatMap((contract) => {
      if (seen.has(contract.contractId)) return [];
      if (isTemplate(contract, DA_REGISTRY_TEMPLATES.transferOffer)) return [];
      if (isTemplate(contract, AMULET_TEMPLATES.transferInstruction)) return [];
      const offer = parseTokenStandardTransferOffer(contract);
      if (offer === null || !configured.trusts(offer.instrumentId.admin, contract)) return [];
      seen.add(contract.contractId);
      return [offer];
    });
  }
  /** Canton Coin's transfer offers among `contracts` of the confirmed `dso`, signed by it and their sender. */
  function amuletTransferOffers(contracts: readonly ActiveContract[], dso: string | undefined): TransferOffer[] {
    if (dso === undefined) return [];
    return contracts.flatMap((contract) => {
      const offer = parseAmuletTransferOffer(contract, dso);
      return offer === null ? [] : [offer];
    });
  }
  /**
   * The party's offers by direction. A self-transfer is outgoing only; a mint offer to the registry admin itself (its
   * `sender` is the admin, standing in for the mint account) is both: the admin receives it and may also withdraw it.
   */
  const byDirection = (offers: readonly TransferOffer[]): TransferOffers => ({
    incoming: offers.filter((offer) => offer.receiver === partyId && (offer.sender !== partyId || offer.mint === true)),
    outgoing: offers.filter((offer) => offer.sender === partyId),
  });
  /** The party's own preapprovals under DA's operator: the party is their only signatory. */
  const ownPreapprovals = (contracts: readonly ActiveContract[], operator: string): TransferPreapproval[] =>
    contracts.flatMap((contract) => {
      const preapproval = parseTransferPreapproval(contract);
      return preapproval !== null &&
        preapproval.receiver === partyId &&
        preapproval.operator === operator &&
        contract.signatories.includes(partyId)
        ? [preapproval]
        : [];
    });

  /** One of `listed`, by contract id; `not-found` otherwise. */
  function find<T extends { readonly contractId: string }>(listed: readonly T[], contractId: string, what: string): T {
    const found = listed.find((item) => item.contractId === contractId);
    if (found === undefined) {
      throw new WalletError(
        'not-found',
        `${what} ${contractId} is not among the wallet's active ${what.toLowerCase()}s`
      );
    }
    return found;
  }

  /**
   * Each configured registry's entry for each of its instruments among `holdings`, by `instrumentKey` (looked up by id
   * at the instrument's own registry; an instrument it did not answer is left out).
   */
  async function registryInstruments(holdings: readonly Holding[]): Promise<Map<string, RegistryInstrument>> {
    const ids = new Map<string, InstrumentId>();
    for (const holding of holdings) {
      if (holding.source === 'token-standard') ids.set(instrumentKey(holding.instrumentId), holding.instrumentId);
    }
    const answers = await Promise.all(
      [...ids.entries()].map(async ([key, instrumentId]) => {
        const entry = await tokenRegistries.get(instrumentId.admin)?.instrument(instrumentId);
        return [key, entry] as const;
      })
    );
    return new Map(answers.flatMap(([key, entry]) => (entry === undefined ? [] : [[key, entry] as const])));
  }

  /**
   * The balances of `holdings`, each with its registry's metadata (Canton Coin's is given: it is looked up apart; the
   * configured registries' come from `instruments`).
   */
  async function balancesWithMetadata(
    holdings: readonly Holding[],
    cantonCoinMetadata: InstrumentMetadata | undefined,
    instruments: ReadonlyMap<string, RegistryInstrument>
  ): Promise<InstrumentBalance[]> {
    return Promise.all(
      instrumentBalances(holdings).map(async (balance) => {
        let metadata: InstrumentMetadata | undefined;
        if (isCantonCoin(balance)) {
          metadata = cantonCoinMetadata;
        } else if (balance.source === 'token-standard') {
          const entry = instruments.get(balance.key);
          metadata =
            entry === undefined ? undefined : { name: entry.name, symbol: entry.symbol, decimals: entry.decimals };
        } else {
          metadata = await registry.instrumentMetadata(balance.instrumentId);
        }
        return metadata === undefined ? balance : { ...balance, metadata };
      })
    );
  }

  /**
   * The raw views of the extra interfaces (`TokenRegistryOptions.extraInterfaceIds`) that the registry of `admin`
   * names, among `contract`'s views, keyed by the id as configured: each one's single, successfully computed view
   * (matched by `Module:Entity`, as the ledger reports a view by package id). Undefined when the registry names none or
   * the contract has none of their views.
   */
  function extraInterfaceViews(
    admin: string,
    contract: ActiveContract | undefined
  ): Readonly<Record<string, unknown>> | undefined {
    const ids = tokenRegistries.get(admin)?.extraInterfaceIds ?? [];
    if (contract === undefined || ids.length === 0) return undefined;
    const views = Object.create(null) as Record<string, unknown>;
    let found = false;
    for (const interfaceId of ids) {
      const value = interfaceViewValue(contract, interfaceId);
      if (value === undefined || value === null) continue;
      views[interfaceId] = value;
      found = true;
    }
    return found ? Object.freeze(views) : undefined;
  }

  /** `entry` with its extra interface views (see {@link extraInterfaceViews}), for a configured registry's entry. */
  function withInterfaceViews<T extends { readonly contractId: string; readonly instrumentId: InstrumentId }>(
    entry: T,
    contractsById: ReadonlyMap<string, ActiveContract>
  ): T {
    if (extraInterfaceFilters.length === 0) return entry;
    const interfaceViews = extraInterfaceViews(entry.instrumentId.admin, contractsById.get(entry.contractId));
    return interfaceViews === undefined ? entry : { ...entry, interfaceViews };
  }

  async function readState(): Promise<WalletState> {
    // Always at least the DA templates, so there is always a snapshot.
    const stateRead = await snapshotWithOptional(stateTemplates, [
      ...tokenStandardStateFilters,
      ...extraInterfaceFilters,
    ]);
    const { offset, contracts } = stateRead.snapshot as AcsSnapshot;
    const registryInterfacesUnavailable = stateRead.omitted.map(filterInterfaceName);
    // Asked only when the party has Canton Coin. The DSO and Canton Coin's metadata are looked up at once, so a
    // snapshot waits for the registry once (see `createAmuletRegistry` for how long).
    const [{ dso, unavailable }, cantonCoinMetadata] = await Promise.all([
      cantonCoinDso(contracts, undefined),
      cantonCoin !== null && anyOf(contracts, CANTON_COIN_HOLDING_TEMPLATES)
        ? cantonCoin.instrumentMetadata()
        : undefined,
    ]);
    const contractsById = new Map(
      extraInterfaceFilters.length === 0 ? [] : contracts.map((contract) => [contract.contractId, contract] as const)
    );
    const holdings = holdingsIn(contracts, dso).map((holding) =>
      holding.source === 'token-standard' ? withInterfaceViews(holding, contractsById) : holding
    );
    const instruments = await registryInstruments(holdings);
    const [operator, balances] = await Promise.all([
      registry.operatorParty(),
      balancesWithMetadata(holdings, cantonCoinMetadata, instruments),
    ]);
    const at = now();
    const withExpiry = (offers: readonly TransferOffer[]): TransferOffer[] =>
      offers.map((offer) => ({ ...offer, expired: isTransferOfferExpired(offer, at) }));
    const withViews = (list: readonly TransferOffer[]): TransferOffer[] =>
      list.map((offer) => (offer.registry === 'token-standard' ? withInterfaceViews(offer, contractsById) : offer));
    const listed = transferOffers(contracts, operator, dso);
    const offers: TransferOffers = { incoming: withViews(listed.incoming), outgoing: withViews(listed.outgoing) };
    const outgoing = withExpiry(offers.outgoing);
    const reclaimable = lockedInExpiredOffers(
      holdings,
      outgoing.filter((offer) => offer.expired === true)
    );
    const inExpiredLocks = unitsByInstrument(
      expiredUnclaimedLocks(holdings, [...offers.incoming, ...offers.outgoing], at)
    );
    return {
      offset,
      holdings,
      balances: balances.map((balance) => ({
        ...balance,
        lockedInExpiredOffers: formatDecimalUnits(reclaimable.get(balance.key) ?? 0n),
        lockedInExpiredLocks: formatDecimalUnits(inExpiredLocks.get(balance.key) ?? 0n),
      })),
      transferOffers: { incoming: withExpiry(offers.incoming), outgoing },
      mintOffers: ownMintOffers(contracts, operator),
      burnRequests: ownBurnRequests(contracts, operator),
      transferPreapprovals: ownPreapprovals(contracts, operator),
      cantonCoinUnavailable: unavailable,
      registryInterfacesUnavailable,
    };
  }

  let inFlight: { readonly writesSettled: number; readonly promise: Promise<WalletState> } | undefined;
  /** The snapshot is shared by concurrent callers, so a caller's `signal` only stops that caller waiting for it. */
  async function loadState({ signal }: WalletCallOptions = {}): Promise<WalletState> {
    throwIfAborted(signal);
    if (inFlight?.writesSettled !== writesSettled) {
      const promise: Promise<WalletState> = readState().finally(() => {
        if (inFlight?.promise === promise) inFlight = undefined;
      });
      inFlight = { writesSettled, promise };
    }
    const shared = inFlight.promise;
    // A cancelled caller may never observe `shared`; other callers still do, so a later failure is never unhandled.
    void shared.catch(() => undefined);
    return signal === undefined ? shared : awaitWithAbort(async () => shared, signal);
  }

  /** A validated, frozen copy of a transfer request, so a later change to the caller's object changes nothing. */
  function plannedRequest(request: TransferRequest): Readonly<TransferRequest> {
    const { memo, requirePreapproval, executeBefore } = request;
    const instrumentId = requireInstrumentId(request.instrumentId);
    return Object.freeze({
      receiver: requireNonEmpty(request.receiver, 'receiver'),
      instrumentId: Object.freeze(instrumentId),
      amount: request.amount,
      ...(memo !== undefined && memo.length > 0 && { memo }),
      ...(requirePreapproval === true && { requirePreapproval }),
      ...(executeBefore !== undefined && { executeBefore: new Date(requireTime(executeBefore, 'executeBefore')) }),
    });
  }

  /**
   * Select inputs and ask the registry for the factory. The factory must be a disclosed contract of a template DA uses
   * for the kind it answered (a direct transfer runs through a `TransferPreapproval`, nothing else does).
   */
  async function prepareTransfer(
    request: Readonly<TransferRequest>,
    signal: AbortSignal | undefined
  ): Promise<{ transfer: TransferSpec; factory: TransferFactory }> {
    const at = now();
    const executeBefore = deadline(request.executeBefore, at, TRANSFER_TTL_MS);
    const dso = await cantonCoinDsoOf(request.instrumentId, signal);
    if (dso !== undefined) return prepareAmuletTransfer(request, dso, at, executeBefore, signal);
    const daHoldings = await readDaHoldings(signal);
    const selection = selectHoldings(daHoldings, {
      owner: partyId,
      instrumentId: request.instrumentId,
      amount: request.amount,
    });
    const transfer: TransferSpec = {
      sender: partyId,
      receiver: request.receiver,
      amount: selection.amount,
      instrumentId: request.instrumentId,
      requestedAt: isoTime(at - REQUESTED_AT_SKEW_MS, 'requestedAt'),
      executeBefore,
      inputHoldingCids: selection.inputHoldingCids,
      meta: { values: request.memo !== undefined ? { [TOKEN_STANDARD_V1_REASON_META_KEY]: request.memo } : {} },
    };
    const factory = await registry.transferFactory(request.instrumentId.admin, transfer, signal);
    const factoryError = factoryTemplateError(factory, DA_TRANSFER_FACTORY_TEMPLATES[factory.transferKind]);
    if (factoryError !== null) {
      throw new RegistryResponseError(`${factoryError} It answered a ${factory.transferKind} transfer.`);
    }
    return { transfer, factory };
  }

  /**
   * A Canton Coin transfer: the party's unlocked `Amulet`s of the confirmed `dso` as inputs, and the factory Canton
   * Coin's registry (Scan) names, which must be a disclosed `ExternalPartyAmuletRules` for every kind. `requestedAt` is
   * a minute in the past (Splice only requires it to be past); the submission stays valid until `executeBefore` while
   * the disclosed context contracts stay active, about `CANTON_COIN_SUBMIT_WINDOW_MS`.
   */
  async function prepareAmuletTransfer(
    request: Readonly<TransferRequest>,
    dso: string,
    at: number,
    executeBefore: string,
    signal: AbortSignal | undefined
  ): Promise<{ transfer: TransferSpec; factory: TransferFactory }> {
    if (cantonCoin === null) throw new WalletError('invalid-input', 'Canton Coin is off for this wallet');
    const holdings = holdingsIn(await read(CANTON_COIN_HOLDING_FILTERS, signal), dso).filter(isCantonCoin);
    // The view's amount is the Amulet's initialAmount, which a transfer spends in full: Splice charges holding fees only
    // when the DSO expires an Amulet, and no output or change fee (AmuletRules `summarizeTransfer`).
    const selection = selectHoldings(holdings, {
      owner: partyId,
      instrumentId: request.instrumentId,
      amount: request.amount,
    });
    const transfer: TransferSpec = {
      sender: partyId,
      receiver: request.receiver,
      amount: selection.amount,
      instrumentId: { admin: dso, id: AMULET_INSTRUMENT_ID },
      requestedAt: isoTime(at - REQUESTED_AT_SKEW_MS, 'requestedAt'),
      executeBefore,
      inputHoldingCids: selection.inputHoldingCids,
      meta: { values: request.memo !== undefined ? { [TOKEN_STANDARD_V1_REASON_META_KEY]: request.memo } : {} },
    };
    const factory = await cantonCoin.transferFactory(transfer, signal);
    const factoryError = factoryTemplateError(factory, AMULET_TRANSFER_FACTORY_TEMPLATES);
    if (factoryError !== null) {
      throw new RegistryResponseError(
        `${AMULET_REGISTRY_NAME}: ${factoryError} It answered a ${factory.transferKind} transfer.`
      );
    }
    return { transfer, factory };
  }

  /** Refuse a planned request that requires a preapproval when the registry would not run it direct. */
  function requirePreapprovalIfAsked(planned: Readonly<TransferRequest>, kind: TransferKind): void {
    if (planned.requirePreapproval === true && kind !== 'direct') {
      throw new WalletError(
        'preapproval-required',
        `The receiver has no matching transfer preapproval (the registry would make a${kind === 'offer' ? 'n offer' : ` ${kind} transfer`}); nothing was submitted`
      );
    }
  }

  /** The submission of a planned transfer, refused with `kind-changed` when the registry now answers another kind. */
  async function plannedTransferSubmission(
    planned: Readonly<TransferRequest>,
    kind: TransferKind,
    signal: AbortSignal | undefined
  ): Promise<WalletSubmission> {
    const { transfer, factory } = await prepareTransfer(planned, signal);
    if (factory.transferKind !== kind) {
      throw new WalletError(
        'kind-changed',
        `The registry would now make a${factory.transferKind === 'offer' ? 'n' : ''} ${factory.transferKind} transfer, not the planned ${kind}; nothing was submitted`
      );
    }
    return transferSubmission(transfer, factory);
  }

  function transferSubmission(transfer: TransferSpec, factory: TransferFactory): WalletSubmission {
    return {
      commands: [
        transferCommand({
          factoryId: factory.factoryId,
          expectedAdmin: transfer.instrumentId.admin,
          transfer,
          context: factory.choiceContextData,
        }),
      ],
      disclosedContracts: factory.disclosedContracts,
    };
  }

  async function planTransfer(request: TransferRequest, call: WalletCallOptions = {}): Promise<TransferPlan> {
    // The plan's own `submit` takes its own signal: this one cancels planning only.
    const planSignal = call.signal;
    throwIfAborted(planSignal);
    const planned = plannedRequest(request);
    await refuseTokenStandardTransfer(planned.instrumentId, planSignal);
    const kind = (await prepareTransfer(planned, planSignal)).factory.transferKind;
    requirePreapprovalIfAsked(planned, kind);
    return Object.freeze({
      kind,
      description: TRANSFER_KIND_DESCRIPTIONS[kind],
      partyId,
      request: planned,
      submit: async ({ signal }: WalletCallOptions = {}) =>
        exclusive(signal, async (): Promise<TransferResult> => {
          const result = await submit(await plannedTransferSubmission(planned, kind, signal), signal);
          return { kind, ...result };
        }),
      prepare: async ({ signal }: WalletCallOptions = {}) =>
        prepared(signal, async () => plannedTransferSubmission(planned, kind, signal)),
    });
  }

  async function answerTransferOfferSubmission(
    transferOfferCid: string,
    action: TransferInstructionAction,
    signal: AbortSignal | undefined
  ): Promise<WalletSubmission> {
    // Read the target first, then resolve only the registry that validates it: the DSO for a Canton Coin offer, DA's
    // operator for a DA offer. Neither offer kind depends on the other registry being up.
    const target = (await readWithOptional(offerTemplates, tokenStandardOfferFilters, signal)).filter(
      (contract) => contract.contractId === transferOfferCid
    );
    let offers: TransferOffers;
    if (cantonCoin !== null && anyOf(target, [AMULET_TEMPLATES.transferInstruction])) {
      const { dso, unavailable } = await cantonCoinDso(target, signal, AMULET_REGISTRY_REQUEST_TIMEOUT_MS);
      if (unavailable) {
        throw new RegistryResponseError(
          `${AMULET_REGISTRY_NAME} could not confirm Canton Coin's DSO party, so transfer offer ${transferOfferCid} cannot be checked; nothing was submitted. Try again later, or pin cantonCoin.dsoParty.`
        );
      }
      offers = byDirection(amuletTransferOffers(target, dso));
    } else if (anyOf(target, [DA_REGISTRY_TEMPLATES.transferOffer])) {
      offers = byDirection(fromRegistry(target, parseTransferOffer, await registry.operatorParty(signal)));
    } else if (hasTokenRegistries) {
      offers = byDirection(tokenStandardOffers(target));
    } else {
      offers = { incoming: [], outgoing: [] };
    }
    const { incoming, outgoing } = offers;
    const offer = find(
      action === 'withdraw' ? outgoing : incoming,
      transferOfferCid,
      action === 'withdraw' ? 'Outgoing transfer offer' : 'Incoming transfer offer'
    );
    if (offer.registry === 'token-standard') refuseTokenStandardAnswer(offer, action);
    return offerAnswerSubmission(offer, action, signal);
  }

  /**
   * Refuse, before any registry call, an action a configured registry's instruction does not let the party take alone
   * (its V2 `availableActions`), and a withdrawal of a mint offer that does not implement V2 (its V1 sender is the mint
   * account's stub party, which nothing can act as).
   */
  function refuseTokenStandardAnswer(offer: TransferOffer, action: TransferInstructionAction): void {
    if (offer.mint === true && action === 'withdraw' && !implementedStandards(offer).includes('v2')) {
      throw new WalletError(
        'invalid-input',
        `Mint offer ${offer.contractId} implements only the V1 TransferInstruction, whose sender is the mint account: it cannot be withdrawn through this wallet; nothing was submitted`
      );
    }
    if (!partyMayAct(offer, action, partyId)) {
      throw new WalletError(
        'invalid-input',
        `Transfer instruction ${offer.contractId} does not let ${partyId} ${action} it alone; nothing was submitted`
      );
    }
  }

  /** Exercise `action` on a transfer offer already read and validated, with its own registry's choice context. */
  async function offerAnswerSubmission(
    offer: TransferOffer,
    action: TransferInstructionAction,
    signal: AbortSignal | undefined
  ): Promise<WalletSubmission> {
    const transferOfferCid = offer.contractId;
    if (offer.registry === 'token-standard') {
      const owner = tokenRegistries.get(offer.instrumentId.admin);
      if (owner === undefined) {
        throw new WalletError(
          'not-found',
          `No registry is configured for ${offer.instrumentId.admin}, so transfer offer ${transferOfferCid} cannot be answered; nothing was submitted`
        );
      }
      const standard = answerStandard(offer, action);
      const tokenContext = await owner.transferInstructionContext(transferOfferCid, action, standard, signal);
      return {
        commands: [
          standard === 'v2'
            ? transferInstructionV2Command(transferOfferCid, action, partyId, tokenContext.choiceContextData)
            : transferInstructionCommand(transferOfferCid, action, tokenContext.choiceContextData),
        ],
        disclosedContracts: tokenContext.disclosedContracts,
      };
    }
    const context =
      offer.registry === 'amulet' && cantonCoin !== null
        ? await cantonCoin.transferInstructionContext(transferOfferCid, action, signal)
        : await registry.transferInstructionContext(offer.instrumentId.admin, transferOfferCid, action, signal);
    return {
      commands: [transferInstructionCommand(transferOfferCid, action, context.choiceContextData)],
      disclosedContracts: context.disclosedContracts,
    };
  }

  /**
   * Withdraw every one of the party's own expired transfer offers of `instrumentId`, one submission each, oldest
   * deadline first; with `releaseLocks`, then release each of the party's own expired Canton Coin locks of it that no
   * active offer names (`LockedAmulet_OwnerExpireLockV2`), oldest expiry first. Read once; each offer is withdrawn
   * through its own registry (Canton Coin's for a Canton Coin offer, DA's for a DA offer), exactly as
   * `withdrawTransferOffer` does. Stops at the first failure: thrown when nothing committed yet, else reported in the
   * result (what committed stays committed; a reload shows it).
   */
  async function runReclaim(
    instrumentIdInput: InstrumentId,
    releaseLocks: boolean,
    signal: AbortSignal | undefined
  ): Promise<WithdrawExpiredResult> {
    const instrumentId = requireInstrumentId(instrumentIdInput);
    // A known DSO decides: a registrar's own `Amulet` (another admin) goes straight to DA's path, never to Scan.
    const knownDso = cantonCoin?.knownDsoParty();
    const isAmuletId =
      cantonCoin !== null &&
      instrumentId.id === AMULET_INSTRUMENT_ID &&
      (knownDso === undefined || instrumentId.admin === knownDso);
    const readLocks = releaseLocks && isAmuletId;
    // On a Canton Coin reclaim DA's offer template is optional: a Splice-only participant refuses it and holds no DA offers.
    const all = isAmuletId
      ? await readWithOptional(
          [AMULET_TEMPLATES.transferInstruction, ...(readLocks ? CANTON_COIN_HOLDING_FILTERS : [])],
          [DA_REGISTRY_TEMPLATES.transferOffer],
          signal
        )
      : await read(offerTemplates, signal);
    const contracts = all.filter((contract) => {
      const transfer = contract.createArgument?.['transfer'];
      return isRecord(transfer) && transfer['sender'] === partyId;
    });
    const candidates: TransferOffer[] = [];
    let cantonCoinUnconfirmed = false;
    let expiredLocks: Holding[] = [];
    if (
      isAmuletId &&
      (readLocks ? anyOf(all, CANTON_COIN_TEMPLATES) : anyOf(contracts, [AMULET_TEMPLATES.transferInstruction]))
    ) {
      const { dso, unavailable } = await cantonCoinDso(all, signal, AMULET_REGISTRY_REQUEST_TIMEOUT_MS);
      cantonCoinUnconfirmed = unavailable;
      candidates.push(...amuletTransferOffers(contracts, dso));
      if (readLocks && dso !== undefined) {
        expiredLocks = expiredUnclaimedLocks(holdingsIn(all, dso), amuletTransferOffers(all, dso), now())
          .filter((holding) => sameInstrument(holding.instrumentId, instrumentId))
          .sort(
            (a, b) =>
              Date.parse(a.lockExpiresAt ?? '') - Date.parse(b.lockExpiresAt ?? '') ||
              (a.contractId < b.contractId ? -1 : 1)
          );
      }
    }
    const cantonCoinUnconfirmedError = (): RegistryResponseError =>
      new RegistryResponseError(
        `${AMULET_REGISTRY_NAME} could not confirm Canton Coin's DSO party, so the wallet's Canton Coin offers cannot be checked; nothing was submitted. Try again later, or pin cantonCoin.dsoParty.`
      );
    const isAmuletOf = candidates.some((offer) => sameInstrument(offer.instrumentId, instrumentId));
    if (!isAmuletOf && expiredLocks.length === 0 && anyOf(contracts, [DA_REGISTRY_TEMPLATES.transferOffer])) {
      let operator: string;
      try {
        operator = await registry.operatorParty(signal);
      } catch (error) {
        // Canton Coin's `Amulet` with an unconfirmed DSO: only Scan can validate its offers, so say that, not why DA's
        // operator (asked in case a registrar issued an `Amulet` of its own) could not be read.
        throwIfAborted(signal);
        if (cantonCoinUnconfirmed) throw cantonCoinUnconfirmedError();
        throw error;
      }
      candidates.push(...fromRegistry(contracts, parseTransferOffer, operator));
    }
    const at = now();
    const expired = byDirection(candidates)
      .outgoing.filter((offer) => sameInstrument(offer.instrumentId, instrumentId) && isTransferOfferExpired(offer, at))
      .sort(
        (a, b) => Date.parse(a.executeBefore) - Date.parse(b.executeBefore) || (a.contractId < b.contractId ? -1 : 1)
      );
    if (expired.length === 0 && expiredLocks.length === 0) {
      if (cantonCoinUnconfirmed) throw cantonCoinUnconfirmedError();
      throw new WalletError(
        'not-found',
        releaseLocks
          ? `The wallet has no expired outgoing transfer offers or expired locks of ${instrumentId.id}; nothing was submitted`
          : `The wallet has no expired outgoing transfer offers of ${instrumentId.id}; nothing was submitted`
      );
    }
    type Step =
      { readonly kind: 'offer'; readonly offer: TransferOffer } | { readonly kind: 'lock'; readonly holding: Holding };
    const steps: Step[] = [
      ...expired.map((offer): Step => ({ kind: 'offer', offer })),
      ...expiredLocks.map((holding): Step => ({ kind: 'lock', holding })),
    ];
    const contractIdOf = (step: Step): string =>
      step.kind === 'offer' ? step.offer.contractId : step.holding.contractId;
    const withdrawn: WithdrawnOffer[] = [];
    const released: ReleasedLock[] = [];
    for (const [index, step] of steps.entries()) {
      try {
        if (step.kind === 'offer') {
          const result = await submit(await offerAnswerSubmission(step.offer, 'withdraw', signal), signal);
          withdrawn.push({
            ...result,
            transferOfferCid: step.offer.contractId,
            amount: step.offer.amount,
            registry: step.offer.registry ?? 'da',
          });
        } else {
          const result = await submit({ commands: [ownerExpireLockCommand(step.holding.contractId)] }, signal);
          released.push({ ...result, lockedHoldingCid: step.holding.contractId, amount: step.holding.amount });
        }
      } catch (error) {
        if (index === 0) throw error;
        return {
          withdrawn,
          released,
          failed: { contractId: contractIdOf(step), error },
          notAttempted: steps.slice(index + 1).map(contractIdOf),
        };
      }
    }
    return { withdrawn, released, notAttempted: [] };
  }

  async function ownMintOffer(mintOfferCid: string, signal: AbortSignal | undefined): Promise<MintOffer> {
    const [contracts, operator] = await Promise.all([
      read(DA_REGISTRY_TEMPLATES.mintOffer, signal),
      registry.operatorParty(signal),
    ]);
    return find(ownMintOffers(contracts, operator), mintOfferCid, 'Mint offer');
  }

  /** The burn request's submission, and the reference it files (the given one or a generated one). */
  async function burnSubmission(
    burn: BurnRequestOptions,
    signal: AbortSignal | undefined
  ): Promise<{ readonly reference: string; readonly submission: WalletSubmission }> {
    const instrumentId = requireInstrumentId(burn.instrumentId);
    refuseCantonCoinBurn(instrumentId);
    const at = now();
    const reference = burn.reference ?? newBurnReference(new Date(at));
    if (typeof reference !== 'string' || !BURN_REFERENCE_PATTERN.test(reference)) {
      throw new WalletError(
        'invalid-input',
        'reference must be 1-100 characters of letters, digits and . _ : - (starting with a letter or digit), with no personal data'
      );
    }
    const executeBefore = deadline(burn.executeBefore, at, BURN_TTL_MS);
    const daHoldings = await readDaHoldings(signal);
    refuseCantonCoinBurn(instrumentId, daHoldings);
    await refuseTokenStandardBurn(instrumentId, daHoldings, signal);
    const selection = selectHoldings(daHoldings, {
      owner: partyId,
      instrumentId,
      amount: burn.amount,
    });
    const factory = await registry.burnRequestContext(
      {
        holder: partyId,
        holdingContractIds: selection.inputHoldingCids,
        instrumentId,
      },
      signal
    );
    const factoryError = factoryTemplateError(factory, DA_BURN_FACTORY_TEMPLATES);
    if (factoryError !== null) throw new RegistryResponseError(factoryError);
    return {
      reference,
      submission: {
        commands: [
          requestBurnCommand({
            allocationFactoryCid: factory.factoryId,
            expectedAdmin: instrumentId.admin,
            burn: {
              instrumentId,
              amount: selection.amount,
              holder: partyId,
              reference,
              requestedAt: isoTime(at - REQUESTED_AT_SKEW_MS, 'requestedAt'),
              executeBefore,
            },
            holdingCids: selection.inputHoldingCids,
            context: factory.choiceContextData,
          }),
        ],
        disclosedContracts: factory.disclosedContracts,
      },
    };
  }

  async function runRequestBurn(burn: BurnRequestOptions, signal: AbortSignal | undefined): Promise<BurnRequestResult> {
    const { reference, submission } = await burnSubmission(burn, signal);
    try {
      const result = await submit(submission, signal);
      return { ...result, reference };
    } catch (error) {
      // The reference may have been generated here: the caller needs it to look the burn request up before a retry,
      // above all after an unknown outcome, when the request may have been filed.
      if (!isWalletSubmitError(error)) throw error;
      throw new WalletSubmitError(error.outcome, `${error.message} Burn reference: ${reference}.`, {
        ...(error.code !== undefined && { code: error.code }),
        ...(error.commandId !== undefined && { commandId: error.commandId }),
        category: error.category,
        ...(error.cantonErrorId !== undefined && { cantonErrorId: error.cantonErrorId }),
        burnReference: reference,
      });
    }
  }

  async function createTransferPreapprovalSubmission(
    preapproval: TransferPreapprovalOptions,
    signal: AbortSignal | undefined
  ): Promise<WalletSubmission> {
    const instrumentAdmin = requireNonEmpty(preapproval.instrumentAdmin, 'instrumentAdmin');
    if (preapproval.provider !== undefined) {
      return cantonCoinPreapprovalSubmission(instrumentAdmin, preapproval, signal);
    }
    // A known DSO (pinned, or confirmed earlier) refuses before any read.
    const knownDso = cantonCoin?.knownDsoParty();
    refuseCantonCoinPreapproval(instrumentAdmin, knownDso);
    const instrumentIds = [...new Set(preapproval.instrumentIds ?? [])];
    if (instrumentIds.length > MAX_PREAPPROVAL_INSTRUMENTS) {
      throw new WalletError(
        'invalid-input',
        `A preapproval allows at most ${MAX_PREAPPROVAL_INSTRUMENTS} instrument ids`
      );
    }
    instrumentIds.forEach((id) => requireNonEmpty(id, 'instrumentIds[]'));
    // Only the party's preapprovals are read (never its holdings, which could exceed the participant's ACS list limit).
    // Unpinned and not yet confirmed, Canton Coin's registry is asked for the DSO alongside, with its usual bounds (the
    // whole request on a first lookup, then a short wait; nothing during the back-off after a failure). When it cannot
    // confirm the DSO, the DA preapproval is still created (fail open): DA writes do not depend on Scan, and a DA
    // preapproval naming the DSO is inert (it lets no Canton Coin in) and can be withdrawn.
    const [contracts, operator, dso] = await Promise.all([
      read(DA_REGISTRY_TEMPLATES.transferPreapproval, signal),
      registry.operatorParty(signal),
      cantonCoin === null || knownDso !== undefined ? knownDso : cantonCoin.dsoParty(signal),
    ]);
    refuseCantonCoinPreapproval(instrumentAdmin, dso);
    const covering = coveringPreapproval(ownPreapprovals(contracts, operator), {
      instrumentAdmin,
      instrumentIds,
      operator,
    });
    if (covering !== null) {
      throw new WalletError(
        'already-exists',
        `Transfer preapproval ${covering.contractId} already covers ${instrumentIds.length === 0 ? 'every instrument' : instrumentIds.join(', ')} of ${instrumentAdmin}; nothing was submitted`
      );
    }
    return {
      commands: [createDaTransferPreapprovalCommand({ operator, receiver: partyId, instrumentAdmin, instrumentIds })],
    };
  }

  /**
   * Request Canton Coin's preapproval from `provider`: a `TransferPreapprovalProposal` naming the confirmed DSO. Fail
   * closed: refused while the DSO cannot be confirmed, for any other admin, and with `already-exists` while the party
   * has a live Canton Coin preapproval or an open request for one (any provider).
   */
  async function cantonCoinPreapprovalSubmission(
    instrumentAdmin: string,
    preapproval: TransferPreapprovalOptions,
    signal: AbortSignal | undefined
  ): Promise<WalletSubmission> {
    const preapprovalProvider = requireNonEmpty(preapproval.provider ?? '', 'provider');
    if (cantonCoin === null) {
      throw new WalletError(
        'invalid-input',
        'provider applies to Canton Coin only, which this wallet does not read (cantonCoin: false); nothing was submitted'
      );
    }
    const instrumentIds = [...new Set(preapproval.instrumentIds ?? [])];
    if (instrumentIds.some((id) => id !== AMULET_INSTRUMENT_ID)) {
      throw new WalletError(
        'invalid-input',
        `A Canton Coin preapproval covers ${AMULET_INSTRUMENT_ID} only: leave instrumentIds empty; nothing was submitted`
      );
    }
    const [contracts, dso] = await Promise.all([
      read([AMULET_TEMPLATES.transferPreapproval, AMULET_TEMPLATES.transferPreapprovalProposal], signal),
      cantonCoin.dsoParty(signal, AMULET_REGISTRY_REQUEST_TIMEOUT_MS),
    ]);
    if (dso === undefined) throw dsoUnconfirmed(`a Canton Coin preapproval for ${instrumentAdmin}`);
    if (instrumentAdmin !== dso) {
      throw new WalletError(
        'invalid-input',
        `provider applies to Canton Coin's preapproval only, and ${instrumentAdmin} is not Canton Coin's DSO party ${dso}; nothing was submitted`
      );
    }
    const at = now();
    for (const contract of contracts) {
      const args = contract.createArgument;
      if (args?.['receiver'] !== partyId || !contract.signatories.includes(partyId)) continue;
      if (isTemplate(contract, AMULET_TEMPLATES.transferPreapproval)) {
        const expiresAt = typeof args['expiresAt'] === 'string' ? Date.parse(args['expiresAt']) : Number.NaN;
        if (args['dso'] !== dso || !contract.signatories.includes(dso) || !(expiresAt > at)) continue;
        throw new WalletError(
          'already-exists',
          `Canton Coin transfer preapproval ${contract.contractId} (provider ${partyText(args['provider'])}) already covers the party; nothing was submitted`
        );
      }
      if (isTemplate(contract, AMULET_TEMPLATES.transferPreapprovalProposal) && args['expectedDso'] === dso) {
        throw new WalletError(
          'already-exists',
          `The party already asked ${partyText(args['provider'])} for a Canton Coin preapproval (${contract.contractId}), which waits for that provider to accept it; nothing was submitted`
        );
      }
    }
    return {
      commands: [
        createAmuletTransferPreapprovalProposalCommand({ receiver: partyId, provider: preapprovalProvider, dso }),
      ],
    };
  }

  /**
   * Release one of the party's own expired Canton Coin locks that no active offer names, as `reclaimLockedTokens` does
   * for each. Refused with `not-found` for anything but the party's locked Canton Coin of the confirmed DSO, and before
   * the lock expired or while an active offer names it (withdraw that offer instead).
   */
  async function releaseExpiredLockSubmission(
    lockedHoldingCid: string,
    signal: AbortSignal | undefined
  ): Promise<WalletSubmission> {
    requireNonEmpty(lockedHoldingCid, 'lockedHoldingCid');
    if (cantonCoin === null) {
      throw new WalletError(
        'invalid-input',
        'Canton Coin is off for this wallet (cantonCoin: false); nothing was prepared'
      );
    }
    const all = await read([AMULET_TEMPLATES.transferInstruction, ...CANTON_COIN_HOLDING_FILTERS], signal);
    const { dso, unavailable } = await cantonCoinDso(all, signal, AMULET_REGISTRY_REQUEST_TIMEOUT_MS);
    if (unavailable) throw dsoUnconfirmed(`locked holding ${lockedHoldingCid}`);
    const locks = holdingsIn(all, dso).filter((holding) => isCantonCoin(holding) && holding.locked);
    const lock = find(locks, lockedHoldingCid, 'Locked Canton Coin holding');
    const offers = amuletTransferOffers(all, dso);
    if (expiredUnclaimedLocks([lock], offers, now()).length === 0) {
      const named = offers.find((offer) => offer.lockedHoldingCid === lockedHoldingCid);
      throw new WalletError(
        'invalid-input',
        named !== undefined
          ? `Locked holding ${lockedHoldingCid} backs transfer offer ${named.contractId}: withdraw the offer to unlock it; nothing was prepared`
          : `The lock on ${lockedHoldingCid} has not expired${lock.lockExpiresAt === undefined ? ' (it has no expiry)' : ` (it expires at ${lock.lockExpiresAt})`}; nothing was prepared`
      );
    }
    return { commands: [ownerExpireLockCommand(lockedHoldingCid)] };
  }

  async function removeTransferPreapprovalSubmission(
    preapprovalCid: string,
    signal: AbortSignal | undefined
  ): Promise<WalletSubmission> {
    const [contracts, operator] = await Promise.all([
      read(DA_REGISTRY_TEMPLATES.transferPreapproval, signal),
      registry.operatorParty(signal),
    ]);
    find(ownPreapprovals(contracts, operator), preapprovalCid, 'Transfer preapproval');
    return { commands: [withdrawTransferPreapprovalCommand(preapprovalCid, partyId)] };
  }

  async function acceptMintOfferSubmission(cid: string, signal: AbortSignal | undefined): Promise<WalletSubmission> {
    await ownMintOffer(cid, signal);
    const context = await registry.mintOfferAcceptContext(cid, signal);
    return {
      commands: [acceptMintOfferCommand(cid, context.choiceContextData)],
      disclosedContracts: context.disclosedContracts,
    };
  }

  async function rejectMintOfferSubmission(cid: string, signal: AbortSignal | undefined): Promise<WalletSubmission> {
    await ownMintOffer(cid, signal);
    return { commands: [rejectMintOfferCommand(cid, MINT_OFFER_REJECT_REASON)] };
  }

  async function cancelBurnRequestSubmission(cid: string, signal: AbortSignal | undefined): Promise<WalletSubmission> {
    const [contracts, operator] = await Promise.all([
      read(DA_REGISTRY_TEMPLATES.burnRequest, signal),
      registry.operatorParty(signal),
    ]);
    find(ownBurnRequests(contracts, operator), cid, 'Burn request');
    return { commands: [cancelBurnRequestCommand(cid)] };
  }

  /** A transfer planned and prepared in one go, refused as `planTransfer` refuses it. */
  async function transferRequestSubmission(
    request: TransferRequest,
    signal: AbortSignal | undefined
  ): Promise<WalletSubmission> {
    const planned = plannedRequest(request);
    await refuseTokenStandardTransfer(planned.instrumentId, signal);
    const { transfer, factory } = await prepareTransfer(planned, signal);
    requirePreapprovalIfAsked(planned, factory.transferKind);
    return transferSubmission(transfer, factory);
  }

  async function prepareAction(
    action: WalletPrepareAction,
    signal: AbortSignal | undefined
  ): Promise<WalletSubmission> {
    switch (action.type) {
      case 'transfer':
        return transferRequestSubmission(action.request, signal);
      case 'acceptTransferOffer':
        return answerTransferOfferSubmission(action.transferOfferCid, 'accept', signal);
      case 'rejectTransferOffer':
        return answerTransferOfferSubmission(action.transferOfferCid, 'reject', signal);
      case 'withdrawTransferOffer':
        return answerTransferOfferSubmission(action.transferOfferCid, 'withdraw', signal);
      case 'acceptMintOffer':
        return acceptMintOfferSubmission(action.mintOfferCid, signal);
      case 'rejectMintOffer':
        return rejectMintOfferSubmission(action.mintOfferCid, signal);
      case 'requestBurn': {
        const { type: _type, ...burn } = action;
        return (await burnSubmission(burn, signal)).submission;
      }
      case 'cancelBurnRequest':
        return cancelBurnRequestSubmission(action.burnRequestCid, signal);
      case 'createTransferPreapproval': {
        const { type: _type, ...preapproval } = action;
        return createTransferPreapprovalSubmission(preapproval, signal);
      }
      case 'removeTransferPreapproval':
        return removeTransferPreapprovalSubmission(action.preapprovalCid, signal);
      case 'releaseExpiredLock':
        return releaseExpiredLockSubmission(action.lockedHoldingCid, signal);
      default:
        throw new WalletError('invalid-input', 'Unknown wallet action; nothing was prepared');
    }
  }

  return {
    partyId,
    network,
    loadState,
    planTransfer,
    acceptTransferOffer: async (cid, { signal } = {}) =>
      exclusive(signal, async () => submit(await answerTransferOfferSubmission(cid, 'accept', signal), signal)),
    rejectTransferOffer: async (cid, { signal } = {}) =>
      exclusive(signal, async () => submit(await answerTransferOfferSubmission(cid, 'reject', signal), signal)),
    withdrawTransferOffer: async (cid, { signal } = {}) =>
      exclusive(signal, async () => submit(await answerTransferOfferSubmission(cid, 'withdraw', signal), signal)),
    withdrawExpiredTransferOffers: async (instrumentId, { signal } = {}) =>
      exclusive(signal, async () => runReclaim(instrumentId, false, signal)),
    reclaimLockedTokens: async (instrumentId, { signal } = {}) =>
      exclusive(signal, async () => runReclaim(instrumentId, true, signal)),
    acceptMintOffer: async (cid, { signal } = {}) =>
      exclusive(signal, async () => submit(await acceptMintOfferSubmission(cid, signal), signal)),
    rejectMintOffer: async (cid, { signal } = {}) =>
      exclusive(signal, async () => submit(await rejectMintOfferSubmission(cid, signal), signal)),
    requestBurn: async (burn, { signal } = {}) => exclusive(signal, async () => runRequestBurn(burn, signal)),
    cancelBurnRequest: async (cid, { signal } = {}) =>
      exclusive(signal, async () => submit(await cancelBurnRequestSubmission(cid, signal), signal)),
    createTransferPreapproval: async (preapproval, { signal } = {}) =>
      exclusive(signal, async () => submit(await createTransferPreapprovalSubmission(preapproval, signal), signal)),
    removeTransferPreapproval: async (cid, { signal } = {}) =>
      exclusive(signal, async () => submit(await removeTransferPreapprovalSubmission(cid, signal), signal)),
    prepare: async (action, { signal } = {}) => prepared(signal, async () => prepareAction(action, signal)),
  };
}
