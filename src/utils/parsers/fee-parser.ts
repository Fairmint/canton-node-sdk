import { ValidationError } from '../../core/errors';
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

function addStrings(a: string, b: string): string {
  // Decimal addition on strings, to avoid float precision loss.
  const [aIntRaw, aDec = ''] = a.split('.');
  const [bIntRaw, bDec = ''] = b.split('.');
  const aInt = aIntRaw ?? '0';
  const bInt = bIntRaw ?? '0';
  const decLen = Math.max(aDec.length, bDec.length);
  const aDecPadded = aDec.padEnd(decLen, '0');
  const bDecPadded = bDec.padEnd(decLen, '0');
  const decSum = (parseInt(aDecPadded, 10) + parseInt(bDecPadded, 10)).toString().padStart(decLen, '0');
  let carry = 0;
  let decResult = decSum;
  if (decSum.length > decLen) {
    carry = parseInt(decSum.slice(0, decSum.length - decLen), 10);
    decResult = decSum.slice(-decLen);
  }
  const intSum = (parseInt(aInt, 10) + parseInt(bInt, 10) + carry).toString();
  return decLen > 0 ? `${intSum}.${decResult}`.replace(/\.?0+$/, '') : intSum;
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
 * @throws ValidationError when the transaction contains no `AmuletRules_Transfer` exercise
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

  let totalFees = holdingFees;
  for (const fee of outputFees) {
    totalFees = addStrings(totalFees, fee);
  }
  totalFees = addStrings(totalFees, senderChangeFee);
  // Pad to 10 decimals for output
  totalFees = parseFloat(totalFees).toFixed(10);

  const balanceChanges: BalanceChange[] = summary.balanceChanges.map(([party, change]) => ({
    party,
    changeToInitialAmountAsOfRoundZero: change.changeToInitialAmountAsOfRoundZero,
    changeToHoldingFeesRate: typeof change.changeToHoldingFeesRate === 'string' ? change.changeToHoldingFeesRate : '0',
  }));

  let totalBalanceChange = '0';
  for (const change of balanceChanges) {
    const amt =
      typeof change.changeToInitialAmountAsOfRoundZero === 'string' ? change.changeToInitialAmountAsOfRoundZero : '0';
    totalBalanceChange = addStrings(totalBalanceChange, amt);
  }
  totalBalanceChange = parseFloat(totalBalanceChange).toFixed(10);

  const totalFeesCalculated = totalFees;
  const isBalanced = Math.abs(parseFloat(totalBalanceChange) + parseFloat(totalFeesCalculated)) < 1e-8;

  const feeValidation: FeeAnalysis['feeValidation'] = {
    isBalanced,
    totalBalanceChange,
    totalFeesCalculated,
    ...(!isBalanced && {
      discrepancy: (parseFloat(totalBalanceChange) + parseFloat(totalFeesCalculated)).toString(),
    }),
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
