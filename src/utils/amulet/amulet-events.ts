import { z } from 'zod';
import { isRecord } from '../../core/utils';
import {
  extractEventsFromTransaction,
  type ParsedArchivedEvent,
  type ParsedCreatedEvent,
  type ParsedExercisedEvent,
  qualifiedTemplateName,
  TransactionParseError,
  TransactionParseErrorCode,
} from '../parsers';

/**
 * Typed readers for the Splice Amulet contracts that Fairmint's reward scripts follow: `FeaturedAppActivityMarker`,
 * `AppRewardCoupon` and `IssuingMiningRound`.
 *
 * Payloads follow the Ledger JSON API's Daml-LF encoding: `Decimal` is a decimal string and is returned as one, so no
 * precision is lost; `Int` (a round number) is a string and is returned as a number; `Optional` is the value or `null`.
 * A contract of a matching template whose payload breaks that shape throws a {@link TransactionParseError} with code
 * `TRANSACTION_MALFORMED_CONTRACT_PAYLOAD`, naming the contract and the field.
 */

const SPLICE_AMULET_PACKAGE_NAME = 'splice-amulet';

/** The Splice Amulet templates these readers know, by `Module:Template`. */
export const SpliceAmuletTemplate = {
  FeaturedAppActivityMarker: 'Splice.Amulet:FeaturedAppActivityMarker',
  AppRewardCoupon: 'Splice.Amulet:AppRewardCoupon',
  IssuingMiningRound: 'Splice.Round:IssuingMiningRound',
} as const;

export type SpliceAmuletTemplate = (typeof SpliceAmuletTemplate)[keyof typeof SpliceAmuletTemplate];

/**
 * Whether a ledger event is of the given Splice Amulet template. The template id needs a package part (a package id or
 * `#package-name`), and its module and template must match exactly. When the event names its package, by `packageName`
 * or a `#package-name` template id, that package must be `splice-amulet`, so another package's template of the same
 * name is not taken for it.
 */
export function isSpliceAmuletEvent(
  event: Pick<ParsedCreatedEvent, 'templateId' | 'packageName'>,
  template: SpliceAmuletTemplate
): boolean {
  if (event.packageName !== undefined && event.packageName !== SPLICE_AMULET_PACKAGE_NAME) return false;
  if (event.templateId.startsWith('#') && !event.templateId.startsWith(`#${SPLICE_AMULET_PACKAGE_NAME}:`)) return false;
  return qualifiedTemplateName(event.templateId) === template;
}

const DecimalSchema = z.string().regex(/^-?\d+(\.\d+)?$/, 'Expected a Daml Decimal string');
const RoundSchema = z.looseObject({
  number: z
    .string()
    .regex(/^\d+$/, 'Expected a non-negative Daml Int string')
    .transform(Number)
    .refine(Number.isSafeInteger, 'Round number is too large'),
});
const TimestampSchema = z.iso.datetime({ offset: true });

const FeaturedAppActivityMarkerPayloadSchema = z.looseObject({
  dso: z.string(),
  provider: z.string(),
  beneficiary: z.string(),
  weight: DecimalSchema,
});

const AppRewardCouponPayloadSchema = z.looseObject({
  dso: z.string(),
  provider: z.string(),
  featured: z.boolean(),
  amount: DecimalSchema,
  round: RoundSchema,
  beneficiary: z.string().nullable().optional(),
});

const IssuingMiningRoundPayloadSchema = z.looseObject({
  dso: z.string(),
  round: RoundSchema,
  issuancePerValidatorRewardCoupon: DecimalSchema,
  issuancePerFeaturedAppRewardCoupon: DecimalSchema,
  issuancePerUnfeaturedAppRewardCoupon: DecimalSchema,
  issuancePerSvRewardCoupon: DecimalSchema,
  opensAt: TimestampSchema,
  targetClosesAt: TimestampSchema,
  optIssuancePerValidatorFaucetCoupon: DecimalSchema.nullable().optional(),
});

/** Where a contract was created: its id, template id and position in the transaction. */
export interface SpliceContractRef {
  readonly contractId: string;
  readonly templateId: string;
  readonly packageName?: string;
  readonly nodeId?: number;
}

/** A created `FeaturedAppActivityMarker`. */
export interface FeaturedAppActivityMarkerContract extends SpliceContractRef {
  readonly dso: string;
  readonly provider: string;
  readonly beneficiary: string;
  /** Share of the action's reward, a Decimal string in (0, 10000]. */
  readonly weight: string;
}

/** A created `AppRewardCoupon`. */
export interface AppRewardCouponContract extends SpliceContractRef {
  readonly dso: string;
  readonly provider: string;
  /** The party that can mint the reward: the coupon's beneficiary, or the provider when it names none. */
  readonly beneficiary: string;
  /** Whether the coupon names its own beneficiary (false when `beneficiary` fell back to the provider). */
  readonly hasExplicitBeneficiary: boolean;
  readonly featured: boolean;
  /** Coupon amount, a Decimal string. */
  readonly amount: string;
  readonly round: number;
}

/** A created `IssuingMiningRound`. Issuance rates are Decimal strings. */
export interface IssuingMiningRoundContract extends SpliceContractRef {
  readonly dso: string;
  readonly round: number;
  readonly issuancePerValidatorRewardCoupon: string;
  readonly issuancePerFeaturedAppRewardCoupon: string;
  readonly issuancePerUnfeaturedAppRewardCoupon: string;
  readonly issuancePerSvRewardCoupon: string;
  /** Present from CIP-3 on; `undefined` on rounds created before it. */
  readonly issuancePerValidatorFaucetCoupon?: string;
  readonly opensAt: string;
  readonly targetClosesAt: string;
}

/** An `AppRewardCoupon` consumed in a transaction. */
export interface ConsumedAppRewardCoupon {
  readonly contractId: string;
  readonly templateId: string;
  /** The consuming choice, when the transaction shows the exercise (e.g. `AppRewardCoupon_DsoExpire`). */
  readonly choice?: string;
  /** The consuming exercise, when the transaction shows it. */
  readonly exercise?: ParsedExercisedEvent;
}

function parsePayload<Schema extends z.ZodType>(
  schema: Schema,
  event: ParsedCreatedEvent,
  template: SpliceAmuletTemplate
): z.output<Schema> {
  const result = schema.safeParse(event.createArgument);
  if (result.success) return result.data;

  const issue = result.error.issues[0];
  const field = issue && issue.path.length > 0 ? issue.path.join('.') : 'createArgument';
  throw new TransactionParseError(
    TransactionParseErrorCode.MALFORMED_CONTRACT_PAYLOAD,
    `Malformed ${template} ${event.contractId}: ${field}: ${issue?.message ?? 'invalid payload'}`,
    { contractId: event.contractId, templateId: event.templateId, field, ...nodeIdOf(event) }
  );
}

function nodeIdOf(event: { readonly nodeId?: number }): { nodeId?: number } {
  return event.nodeId === undefined ? {} : { nodeId: event.nodeId };
}

function refOf(event: ParsedCreatedEvent): SpliceContractRef {
  return {
    contractId: event.contractId,
    templateId: event.templateId,
    ...(event.packageName === undefined ? {} : { packageName: event.packageName }),
    ...nodeIdOf(event),
  };
}

/** Reads a created `FeaturedAppActivityMarker` event. Throws on a malformed payload. */
export function parseFeaturedAppActivityMarker(event: ParsedCreatedEvent): FeaturedAppActivityMarkerContract {
  const payload = parsePayload(
    FeaturedAppActivityMarkerPayloadSchema,
    event,
    SpliceAmuletTemplate.FeaturedAppActivityMarker
  );
  return {
    ...refOf(event),
    dso: payload.dso,
    provider: payload.provider,
    beneficiary: payload.beneficiary,
    weight: payload.weight,
  };
}

/** Reads a created `AppRewardCoupon` event. Throws on a malformed payload. */
export function parseAppRewardCoupon(event: ParsedCreatedEvent): AppRewardCouponContract {
  const payload = parsePayload(AppRewardCouponPayloadSchema, event, SpliceAmuletTemplate.AppRewardCoupon);
  const explicitBeneficiary = payload.beneficiary ?? undefined;
  return {
    ...refOf(event),
    dso: payload.dso,
    provider: payload.provider,
    beneficiary: explicitBeneficiary ?? payload.provider,
    hasExplicitBeneficiary: explicitBeneficiary !== undefined,
    featured: payload.featured,
    amount: payload.amount,
    round: payload.round.number,
  };
}

/** Reads a created `IssuingMiningRound` event. Throws on a malformed payload. */
export function parseIssuingMiningRound(event: ParsedCreatedEvent): IssuingMiningRoundContract {
  const payload = parsePayload(IssuingMiningRoundPayloadSchema, event, SpliceAmuletTemplate.IssuingMiningRound);
  const faucet = payload.optIssuancePerValidatorFaucetCoupon ?? undefined;
  return {
    ...refOf(event),
    dso: payload.dso,
    round: payload.round.number,
    issuancePerValidatorRewardCoupon: payload.issuancePerValidatorRewardCoupon,
    issuancePerFeaturedAppRewardCoupon: payload.issuancePerFeaturedAppRewardCoupon,
    issuancePerUnfeaturedAppRewardCoupon: payload.issuancePerUnfeaturedAppRewardCoupon,
    issuancePerSvRewardCoupon: payload.issuancePerSvRewardCoupon,
    ...(faucet === undefined ? {} : { issuancePerValidatorFaucetCoupon: faucet }),
    opensAt: payload.opensAt,
    targetClosesAt: payload.targetClosesAt,
  };
}

/**
 * The created events of one Splice Amulet template in a transaction, in node order. Accepts whatever
 * `extractEventsFromTransaction` accepts. Use it with a `parse*` reader to handle a malformed contract per event.
 */
export function findSpliceAmuletCreatedEvents(
  transaction: unknown,
  template: SpliceAmuletTemplate
): ParsedCreatedEvent[] {
  return extractEventsFromTransaction(transaction).created.filter((event) => isSpliceAmuletEvent(event, template));
}

/** Every `FeaturedAppActivityMarker` a transaction creates. Throws if any is malformed. */
export function extractFeaturedAppActivityMarkers(transaction: unknown): FeaturedAppActivityMarkerContract[] {
  return findSpliceAmuletCreatedEvents(transaction, SpliceAmuletTemplate.FeaturedAppActivityMarker).map(
    parseFeaturedAppActivityMarker
  );
}

/** Every `AppRewardCoupon` a transaction creates. Throws if any is malformed. */
export function extractAppRewardCoupons(transaction: unknown): AppRewardCouponContract[] {
  return findSpliceAmuletCreatedEvents(transaction, SpliceAmuletTemplate.AppRewardCoupon).map(parseAppRewardCoupon);
}

/** Every `IssuingMiningRound` a transaction creates. Throws if any is malformed. */
export function extractIssuingMiningRounds(transaction: unknown): IssuingMiningRoundContract[] {
  return findSpliceAmuletCreatedEvents(transaction, SpliceAmuletTemplate.IssuingMiningRound).map(
    parseIssuingMiningRound
  );
}

/**
 * Every `AppRewardCoupon` a transaction consumes, once per contract. A coupon shows up as an archived event (flat
 * transactions), as a consuming exercise (ledger-effects transactions), or both; the exercise, when present, supplies
 * the choice.
 */
export function extractConsumedAppRewardCoupons(transaction: unknown): ConsumedAppRewardCoupon[] {
  const { archived, exercised } = extractEventsFromTransaction(transaction);
  const byContractId = new Map<string, ConsumedAppRewardCoupon>();

  const consumingExercises = exercised.filter(
    (event) => event.consuming === true && isSpliceAmuletEvent(event, SpliceAmuletTemplate.AppRewardCoupon)
  );
  for (const exercise of consumingExercises) {
    byContractId.set(exercise.contractId, {
      contractId: exercise.contractId,
      templateId: exercise.templateId,
      choice: exercise.choice,
      exercise,
    });
  }

  const archives: ParsedArchivedEvent[] = archived.filter((event) =>
    isSpliceAmuletEvent(event, SpliceAmuletTemplate.AppRewardCoupon)
  );
  for (const archive of archives) {
    if (!byContractId.has(archive.contractId)) {
      byContractId.set(archive.contractId, { contractId: archive.contractId, templateId: archive.templateId });
    }
  }

  return [...byContractId.values()];
}

/** A Splice `TransferSummary`'s `inputAppRewardAmount`, when `value` is one. */
function summaryAppRewardAmount(summary: unknown): string | undefined {
  if (!isRecord(summary)) return undefined;
  const amount = DecimalSchema.safeParse(summary['inputAppRewardAmount']);
  return amount.success ? amount.data : undefined;
}

/** The amount in a `TransferResult` a choice returns inside its own result. */
function wrappedAppRewardAmount(transferResult: unknown): string | undefined {
  return isRecord(transferResult) ? summaryAppRewardAmount(transferResult['summary']) : undefined;
}

/**
 * The app reward a transfer redeemed: the `inputAppRewardAmount` of the first transfer summary among the transaction's
 * exercise results, in node order, as a Decimal string. Pass a transaction read with
 * `TRANSACTION_SHAPE_LEDGER_EFFECTS`, which carries exercise results. A summary is found as `AmuletRules_Transfer`
 * returns it (`summary`), inside a `TransferResult` another choice returns (`transferResult.summary`, as
 * `AmuletRules_CreateTransferPreapproval` does, or `result.summary`, as `TransferPreapproval_Send` does), and in a
 * `WalletAppInstall_ExecuteBatch` outcome (`COO_CompleteAcceptedTransfer`). `undefined` when no transfer summary names
 * one, as in a coupon expiry.
 */
export function findInputAppRewardAmount(transaction: unknown): string | undefined {
  for (const { exerciseResult } of extractEventsFromTransaction(transaction).exercised) {
    if (!isRecord(exerciseResult)) continue;

    const direct =
      summaryAppRewardAmount(exerciseResult['summary']) ??
      wrappedAppRewardAmount(exerciseResult['transferResult']) ??
      wrappedAppRewardAmount(exerciseResult['result']);
    if (direct !== undefined) return direct;

    const { outcomes } = exerciseResult;
    if (!Array.isArray(outcomes)) continue;
    for (const outcome of outcomes) {
      if (!isRecord(outcome) || outcome['tag'] !== 'COO_CompleteAcceptedTransfer') continue;
      const { value } = outcome;
      const inBatch =
        isRecord(value) && isRecord(value['_1']) ? summaryAppRewardAmount(value['_1']['summary']) : undefined;
      if (inBatch !== undefined) return inBatch;
    }
  }

  return undefined;
}
