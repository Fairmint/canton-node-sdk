import { ValidationError } from '../../core/errors';
import { formatDecimal, parseDecimal, sumDecimals, type ScaledDecimal } from '../../da-registry/setup/decimal';
import { findExercisedEvent, type ParsedExercisedEvent } from './event-parser';

export interface BalanceChange {
  readonly party: string;
  readonly changeToInitialAmountAsOfRoundZero: string;
  readonly changeToHoldingFeesRate: string;
}

export interface FeeSummary {
  readonly holdingFees: string;
  readonly outputFees: readonly string[];
  readonly senderChangeFee: string;
  readonly senderChangeAmount: string;
  readonly amuletPrice: string;
}

export interface FeeAnalysis {
  readonly totalFees: string;
  readonly feeBreakdown: {
    readonly holdingFees: string;
    readonly outputFees: readonly string[];
    readonly senderChangeFee: string;
  };
  readonly balanceChanges: readonly BalanceChange[];
  readonly feeValidation: {
    readonly isBalanced: boolean;
    readonly totalBalanceChange: string;
    readonly totalFeesCalculated: string;
    readonly discrepancy?: string | undefined;
  };
}

interface ExerciseResultSummary {
  inputAppRewardAmount: string;
  inputValidatorRewardAmount: string;
  inputSvRewardAmount: string;
  inputAmuletAmount: string;
  balanceChanges: Array<
    [
      string,
      {
        changeToInitialAmountAsOfRoundZero: string;
        changeToHoldingFeesRate: string;
      },
    ]
  >;
  holdingFees: string;
  outputFees: string[];
  senderChangeFee: string;
  senderChangeAmount: string;
  amuletPrice: string;
  inputValidatorFaucetAmount: string;
}

interface ExerciseResult {
  round: {
    number: string;
  };
  summary: ExerciseResultSummary;
  createdAmulets: Array<{
    tag: string;
    value: string;
  }>;
  senderChangeAmulet: string;
}

function isExerciseResult(obj: unknown): obj is ExerciseResult {
  return (
    typeof obj === 'object' && obj !== null && 'summary' in obj && typeof (obj as ExerciseResult).summary === 'object'
  );
}

function isExerciseResultSummary(obj: unknown): obj is ExerciseResultSummary {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    'holdingFees' in obj &&
    'outputFees' in obj &&
    'senderChangeFee' in obj &&
    'balanceChanges' in obj
  );
}

/** Fees and balance changes may differ by less than this, 10^-8, and still count as balanced. */
const BALANCE_TOLERANCE = parseDecimal('0.00000001');

function parseAmount(field: string, value: string): ScaledDecimal {
  try {
    return parseDecimal(value);
  } catch {
    throw new ValidationError(`${field} is not a decimal amount`, { [field]: value });
  }
}

/** Always 10 decimal places, as the ledger prints Decimals. */
function formatTotal(value: ScaledDecimal): string {
  const [whole = '0', fraction = ''] = formatDecimal(value).split('.');
  return `${whole}.${fraction.padEnd(10, '0')}`;
}

const AMULET_RULES_TRANSFER_CHOICE = 'AmuletRules_Transfer';

/**
 * Parses fee information from a transaction that contains an `AmuletRules_Transfer` exercise. Accepts anything
 * {@link findExercisedEvent} understands: a submit-and-wait-for-transaction response, a `getUpdateById` /
 * `getUpdateByOffset` response, a `JsTransaction`, or a bare event array — fetched with
 * `TRANSACTION_SHAPE_LEDGER_EFFECTS` so exercised events are present.
 *
 * @example
 *   ```ts
 *   const analysis = parseFeesFromTransaction(response);
 *   console.log(analysis.totalFees, analysis.feeBreakdown.holdingFees);
 *   ```;
 *
 * @param transaction - Transaction containing an `AmuletRules_Transfer` exercise
 * @returns Structured totals, per-party balance deltas, and simple arithmetic validation flags
 * @throws ValidationError when the transaction contains no `AmuletRules_Transfer` exercise, or an amount is not a
 *   decimal
 */
export function parseFeesFromTransaction(transaction: unknown): FeeAnalysis {
  const amuletRulesEvent = findExercisedEvent(transaction, AMULET_RULES_TRANSFER_CHOICE);

  if (!amuletRulesEvent) {
    throw new ValidationError('No AmuletRules_Transfer event found in transaction');
  }

  return parseFeesFromExercisedEvent(amuletRulesEvent);
}

/** Parses fee information from a parsed `AmuletRules_Transfer` exercised event. */
export function parseFeesFromExercisedEvent(exercisedEvent: ParsedExercisedEvent): FeeAnalysis {
  if (exercisedEvent.choice !== AMULET_RULES_TRANSFER_CHOICE) {
    throw new ValidationError(
      'No fee information found in exercised event - only AmuletRules_Transfer choices contain fee data',
      { choice: exercisedEvent.choice }
    );
  }

  const { exerciseResult } = exercisedEvent;

  if (!isExerciseResult(exerciseResult) || !isExerciseResultSummary(exerciseResult.summary)) {
    throw new ValidationError('No fee information found in exercise result', {
      hasResult: Boolean(exerciseResult),
    });
  }

  const { summary } = exerciseResult;

  const holdingFees = typeof summary.holdingFees === 'string' ? summary.holdingFees : '0';
  const outputFees = Array.isArray(summary.outputFees) ? summary.outputFees : [];
  const senderChangeFee = typeof summary.senderChangeFee === 'string' ? summary.senderChangeFee : '0';

  const feeTotal = sumDecimals([
    parseAmount('holdingFees', holdingFees),
    ...outputFees.map((fee) => parseAmount('outputFees', fee)),
    parseAmount('senderChangeFee', senderChangeFee),
  ]);
  const totalFees = formatTotal(feeTotal);

  const balanceChanges: BalanceChange[] = summary.balanceChanges.map(([party, change]) => ({
    party,
    changeToInitialAmountAsOfRoundZero: change.changeToInitialAmountAsOfRoundZero,
    changeToHoldingFeesRate: typeof change.changeToHoldingFeesRate === 'string' ? change.changeToHoldingFeesRate : '0',
  }));

  const changeTotal = sumDecimals(
    balanceChanges.map(({ changeToInitialAmountAsOfRoundZero: change }) =>
      parseAmount('changeToInitialAmountAsOfRoundZero', typeof change === 'string' ? change : '0')
    )
  );

  const discrepancy = changeTotal + feeTotal;
  const isBalanced = discrepancy < BALANCE_TOLERANCE && -discrepancy < BALANCE_TOLERANCE;

  const feeValidation: FeeAnalysis['feeValidation'] = {
    isBalanced,
    totalBalanceChange: formatTotal(changeTotal),
    totalFeesCalculated: totalFees,
    ...(!isBalanced && { discrepancy: formatDecimal(discrepancy) }),
  };

  return {
    totalFees,
    feeBreakdown: {
      holdingFees,
      outputFees,
      senderChangeFee,
    },
    balanceChanges,
    feeValidation,
  };
}

/** Formats a fee amount for display with `decimals` decimal places (default 10). */
export function formatFeeAmount(amount: string, decimals = 10): string {
  const num = parseFloat(amount);
  return num.toFixed(decimals);
}

/** Checks that no fee component is negative and that the fees balance; returns the errors, empty if valid. */
export function validateFeeAnalysis(feeAnalysis: FeeAnalysis): string[] {
  const errors: string[] = [];

  if (parseFloat(feeAnalysis.feeBreakdown.holdingFees) < 0) {
    errors.push('Holding fees cannot be negative');
  }

  if (parseFloat(feeAnalysis.feeBreakdown.senderChangeFee) < 0) {
    errors.push('Sender change fee cannot be negative');
  }

  for (const fee of feeAnalysis.feeBreakdown.outputFees) {
    if (parseFloat(fee) < 0) {
      errors.push('Output fees cannot be negative');
      break;
    }
  }

  if (!feeAnalysis.feeValidation.isBalanced) {
    errors.push(`Fee balance mismatch: ${feeAnalysis.feeValidation.discrepancy ?? 'unknown'}`);
  }

  return errors;
}
