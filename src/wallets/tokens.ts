/**
 * One view per token of a wallet state, so a page renders Canton Coin and DA Registry tokens alike. Also the rules that
 * decide which of the party's transfer offers and locks are expired, and how much of a token they keep locked.
 */
import { AMULET_INSTRUMENT_ID, CANTON_COIN_METADATA } from './amulet/constants';
import type { BurnRequest, MintOffer, TransferOffer, TransferPreapproval } from './contracts';
import { coveringPreapproval } from './contracts';
import { formatDecimalUnits, parseDecimalUnits } from './decimal';
import { instrumentKey, isCantonCoin, type Holding, type InstrumentBalance, type InstrumentMetadata } from './holdings';
import type { InstrumentId } from './types';

/**
 * Whether `executeBefore` has passed at `atMs`. Ledger time decides and can differ a little; an unreadable one is not
 * expired.
 */
export function isTransferOfferExpired(offer: Pick<TransferOffer, 'executeBefore'>, atMs: number): boolean {
  const deadline = Date.parse(offer.executeBefore);
  return !Number.isNaN(deadline) && deadline <= atMs;
}

/**
 * Per instrument (by `instrumentKey`), the locked units that `offers` (the party's own expired outgoing offers) keep
 * locked, capped at its locked total. An offer that names its locked holding (Canton Coin) counts that holding's
 * amount, or nothing once the lock is gone; an offer that names none (DA) counts its own amount.
 */
export function lockedInExpiredOffers(
  holdings: readonly Holding[],
  offers: readonly TransferOffer[]
): Map<string, bigint> {
  const lockedHoldings = new Map(holdings.filter((h) => h.locked).map((h) => [h.contractId, h]));
  const lockedTotals = new Map<string, bigint>();
  for (const holding of lockedHoldings.values()) {
    const key = instrumentKey(holding.instrumentId);
    lockedTotals.set(key, (lockedTotals.get(key) ?? 0n) + (parseDecimalUnits(holding.amount) ?? 0n));
  }
  const counted = new Set<string>();
  const totals = new Map<string, bigint>();
  for (const offer of offers) {
    const key = instrumentKey(offer.instrumentId);
    let units: bigint;
    if (offer.lockedHoldingCid !== undefined) {
      const holding = lockedHoldings.get(offer.lockedHoldingCid);
      if (holding === undefined || counted.has(holding.contractId)) continue;
      counted.add(holding.contractId);
      units = parseDecimalUnits(holding.amount) ?? 0n;
    } else {
      units = parseDecimalUnits(offer.amount) ?? 0n;
    }
    totals.set(key, (totals.get(key) ?? 0n) + units);
  }
  for (const [key, units] of totals) {
    const cap = lockedTotals.get(key) ?? 0n;
    if (units > cap) totals.set(key, cap);
  }
  return totals;
}

/**
 * The party's own Canton Coin locks that expired at `atMs` and that none of `offers` (any direction) names, which
 * Splice lets the owner alone release. An active offer's lock is left to withdrawing that offer. `holdings` are the
 * party's own.
 */
export function expiredUnclaimedLocks(
  holdings: readonly Holding[],
  offers: ReadonlyArray<Pick<TransferOffer, 'lockedHoldingCid'>>,
  atMs: number
): Holding[] {
  const named = new Set(
    offers.flatMap((offer) => (offer.lockedHoldingCid === undefined ? [] : [offer.lockedHoldingCid]))
  );
  return holdings.filter((holding) => {
    if (!holding.locked || !isCantonCoin(holding) || holding.lockExpiresAt === undefined) return false;
    const expiry = Date.parse(holding.lockExpiresAt);
    return !Number.isNaN(expiry) && expiry <= atMs && !named.has(holding.contractId);
  });
}

export function unitsByInstrument(holdings: readonly Holding[]): Map<string, bigint> {
  const totals = new Map<string, bigint>();
  for (const holding of holdings) {
    const key = instrumentKey(holding.instrumentId);
    totals.set(key, (totals.get(key) ?? 0n) + (parseDecimalUnits(holding.amount) ?? 0n));
  }
  return totals;
}

/** What this wallet can do with a token. */
export interface TokenCapabilities {
  /** Send it (`planTransfer`, `submitTransfer`). Not a configured registry's token. */
  readonly send: boolean;
  /** Redeem it (`requestBurn`). Not Canton Coin, which has no holder burn. */
  readonly burn: boolean;
  /**
   * Pre-approve incoming transfers of it (`createTransferPreapproval`). Canton Coin's is requested from a `provider`
   * the caller chooses.
   */
  readonly preapprove: boolean;
  /** Accept or reject incoming transfer offers of it. */
  readonly answerOffers: boolean;
  /** Withdraw the party's own offers of it, expired ones included. */
  readonly withdrawOffers: boolean;
  /**
   * Accept or reject DA mint offers of it. Only DA Registry tokens have them; a token-standard registry's mint offer is
   * an incoming transfer offer (`TransferOffer.mint`), answered with `answerOffers`.
   */
  readonly answerMintOffers: boolean;
}

/** Everything a page shows for one token, from one wallet state (see {@link walletTokens}). */
export interface WalletToken {
  /** `instrumentKey(instrumentId)`: a React `key` and a picker value. Opaque: compare it, do not parse it. */
  readonly key: string;
  readonly instrumentId: InstrumentId;
  /** The registry's symbol (`CC`, `CNTN`), else the instrument id. Label the picker with it. */
  readonly symbol: string;
  /** The registry's name (`Canton Coin`), else the instrument id. */
  readonly name: string;
  /** Decimal places to show and accept: the registry's, else 10. */
  readonly decimals: number;
  /** The registry's metadata, when it answered. */
  readonly metadata?: InstrumentMetadata;
  /** Spendable (unlocked) total, 10 decimal places. */
  readonly available: string;
  /** Locked total (offers, redemptions, allocations in flight), 10 decimal places. */
  readonly locked: string;
  /**
   * The part of `locked` that `reclaimLockedTokens` would unlock, 10 decimal places. Exact for Canton Coin; an estimate
   * for a DA token, whose offers name no locked holding.
   */
  readonly lockedReclaimable: string;
  /** Whether `reclaimLockedTokens` has something to do. Show the Reclaim button on it, not on `lockedReclaimable`. */
  readonly canReclaim: boolean;
  readonly holdingCount: number;
  readonly isCantonCoin: boolean;
  /**
   * Whether the token is of a configured registry (`WalletOptions.registries`): it is listed and its offers answered,
   * but it is not sent, burnt or pre-approved through the wallet.
   */
  readonly isTokenStandard: boolean;
  readonly capabilities: TokenCapabilities;
  /**
   * Transfer offers of this token. `expiredIncoming` is the part of `incoming` the party can only reject (hide Accept);
   * `expiredOutgoing` the part of `outgoing` no receiver can accept any more (`reclaimLockedTokens` withdraws them).
   */
  readonly offers: {
    readonly incoming: readonly WalletTokenOffer[];
    readonly outgoing: readonly WalletTokenOffer[];
    readonly expiredIncoming: readonly WalletTokenOffer[];
    readonly expiredOutgoing: readonly WalletTokenOffer[];
  };
  readonly mintOffers: readonly MintOffer[];
  readonly burnRequests: readonly BurnRequest[];
  /**
   * The party's DA preapproval that covers this token (issuer-wide, or naming it), or null. Always null for Canton
   * Coin: read `preapprovalStatus`.
   */
  readonly preapproval: TransferPreapproval | null;
  /**
   * Every DA preapproval of the party that applies to this token, issuer-wide or naming it (list them to withdraw).
   * Always empty for Canton Coin.
   */
  readonly preapprovals: readonly TransferPreapproval[];
  /**
   * True on the entry `includeEmptyCantonCoin` added while Canton Coin could not be confirmed
   * (`WalletState.cantonCoinUnavailable`): show why its balance is missing instead of a zero.
   */
  readonly unavailable: boolean;
  /**
   * `covered` (`preapproval` is set) or `none` for a DA token. `unknown` for Canton Coin, whose Splice
   * `TransferPreapproval` this wallet does not read (never say the party has none), and for a configured registry's
   * token, which DA preapprovals do not cover.
   */
  readonly preapprovalStatus: 'covered' | 'none' | 'unknown';
}

/** The parts of a `WalletState` {@link walletTokens} reads. */
export interface WalletTokensInput {
  readonly balances: readonly InstrumentBalance[];
  readonly transferOffers: { readonly incoming: readonly TransferOffer[]; readonly outgoing: readonly TransferOffer[] };
  readonly mintOffers: readonly MintOffer[];
  readonly burnRequests: readonly BurnRequest[];
  readonly transferPreapprovals: readonly TransferPreapproval[];
  /** `WalletState.cantonCoinUnavailable`: absent reads as false. */
  readonly cantonCoinUnavailable?: boolean;
}

export type WalletTokenOffer = TransferOffer & {
  /** Whether `executeBefore` had passed when the state was read (`TransferOffer.expired`, absent read as false). */
  readonly expired: boolean;
};

export interface WalletTokensOptions {
  /**
   * When the state names no Canton Coin, add an entry with zero balances anyway, so a page can show it before the party
   * holds any. The state does not name the DSO party then, so that entry's `instrumentId.admin` is `''` and no wallet
   * action can name it. Default false.
   */
  readonly includeEmptyCantonCoin?: boolean;
}

const ZERO = formatDecimalUnits(0n);
const units = (text: string | undefined): bigint => (text === undefined ? 0n : (parseDecimalUnits(text) ?? 0n));
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * One {@link WalletToken} per token the state names in a balance, an offer, a mint offer or a burn request (with zero
 * balances when the party holds none), sorted by symbol, then instrument id, then admin, by code unit.
 */
export function walletTokens(state: WalletTokensInput, options: WalletTokensOptions = {}): WalletToken[] {
  interface Draft {
    instrumentId: InstrumentId;
    balance?: InstrumentBalance;
    cantonCoin: boolean;
    tokenStandard: boolean;
  }
  const drafts = new Map<string, Draft>();
  const note = (
    instrumentId: InstrumentId,
    cantonCoin: boolean,
    tokenStandard: boolean,
    balance?: InstrumentBalance
  ): void => {
    const key = instrumentKey(instrumentId);
    const draft = drafts.get(key) ?? { instrumentId, cantonCoin: false, tokenStandard: false };
    draft.cantonCoin ||= cantonCoin;
    draft.tokenStandard ||= tokenStandard;
    if (balance !== undefined) draft.balance = balance;
    drafts.set(key, draft);
  };
  for (const balance of state.balances) {
    note(balance.instrumentId, balance.source === 'amulet', balance.source === 'token-standard', balance);
  }
  for (const offer of [...state.transferOffers.incoming, ...state.transferOffers.outgoing]) {
    note(offer.instrumentId, offer.registry === 'amulet', offer.registry === 'token-standard');
  }
  for (const item of [...state.mintOffers, ...state.burnRequests]) note(item.instrumentId, false, false);
  if (options.includeEmptyCantonCoin === true && ![...drafts.values()].some((draft) => draft.cantonCoin)) {
    // The DSO party is not in the state: an empty admin, so nothing acts on this entry's instrument.
    note({ admin: '', id: AMULET_INSTRUMENT_ID }, true, false);
  }
  const cantonCoinUnavailable = state.cantonCoinUnavailable === true;
  const withExpiry = (offer: TransferOffer): WalletTokenOffer => ({ ...offer, expired: offer.expired === true });

  const of = <T extends { readonly instrumentId: InstrumentId }>(list: readonly T[], key: string): T[] =>
    list.filter((item) => instrumentKey(item.instrumentId) === key);

  return [...drafts.entries()]
    .map(([key, { instrumentId, balance, cantonCoin, tokenStandard }]): WalletToken => {
      const daToken = !cantonCoin && !tokenStandard;
      // An empty admin is `includeEmptyCantonCoin`'s placeholder: nothing can act on it.
      const sendable = daToken || (cantonCoin && instrumentId.admin !== '');
      // Canton Coin offered before the party holds any has no balance to carry the registry's answer.
      const metadata = balance?.metadata ?? (cantonCoin ? CANTON_COIN_METADATA : undefined);
      const incoming = of(state.transferOffers.incoming, key).map(withExpiry);
      const outgoing = of(state.transferOffers.outgoing, key).map(withExpiry);
      const expiredOutgoing = outgoing.filter((offer) => offer.expired);
      const lockedUnits = units(balance?.locked);
      const inLocks = units(balance?.lockedInExpiredLocks);
      const reclaimable = units(balance?.lockedInExpiredOffers) + inLocks;
      const preapprovals = !daToken
        ? []
        : state.transferPreapprovals.filter(
            (candidate) =>
              candidate.instrumentAdmin === instrumentId.admin &&
              (candidate.instrumentIds.length === 0 || candidate.instrumentIds.includes(instrumentId.id))
          );
      const preapproval = coveringPreapproval(preapprovals, {
        instrumentAdmin: instrumentId.admin,
        instrumentIds: [instrumentId.id],
      });
      return {
        key,
        instrumentId,
        symbol: metadata?.symbol ?? instrumentId.id,
        name: metadata?.name ?? instrumentId.id,
        decimals: metadata?.decimals ?? 10,
        ...(metadata !== undefined && { metadata }),
        available: balance?.unlocked ?? ZERO,
        locked: balance?.locked ?? ZERO,
        lockedReclaimable: formatDecimalUnits(reclaimable > lockedUnits ? lockedUnits : reclaimable),
        // `reclaimLockedTokens` covers DA's and Canton Coin's offers; a configured registry's are withdrawn one by one.
        canReclaim: !tokenStandard && (expiredOutgoing.length > 0 || inLocks > 0n),
        holdingCount: balance?.holdingCount ?? 0,
        isCantonCoin: cantonCoin,
        isTokenStandard: tokenStandard,
        capabilities: {
          send: sendable,
          burn: daToken,
          preapprove: sendable,
          answerOffers: true,
          withdrawOffers: true,
          answerMintOffers: daToken,
        },
        offers: {
          incoming,
          outgoing,
          expiredIncoming: incoming.filter((offer) => offer.expired),
          expiredOutgoing,
        },
        mintOffers: of(state.mintOffers, key),
        burnRequests: of(state.burnRequests, key),
        preapproval,
        preapprovals,
        preapprovalStatus: !daToken ? 'unknown' : preapproval === null ? 'none' : 'covered',
        unavailable: cantonCoin && cantonCoinUnavailable,
      };
    })
    .sort(
      (a, b) =>
        compareText(a.symbol, b.symbol) ||
        compareText(a.instrumentId.id, b.instrumentId.id) ||
        compareText(a.instrumentId.admin, b.instrumentId.admin)
    );
}

/**
 * The token a page opens on: the one whose `key` is `pickedKey` while it is still listed, else the first whose symbol
 * is `prefer.symbol`, else the first token; null when `tokens` is empty.
 */
export function selectWalletToken(
  tokens: readonly WalletToken[],
  pickedKey: string | null,
  prefer?: { readonly symbol: string }
): WalletToken | null {
  return (
    tokens.find((token) => token.key === pickedKey) ??
    (prefer === undefined ? undefined : tokens.find((token) => token.symbol === prefer.symbol)) ??
    tokens[0] ??
    null
  );
}
