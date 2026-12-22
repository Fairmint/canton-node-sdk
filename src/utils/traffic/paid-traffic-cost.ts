import { type Completion } from '../../clients/ledger-json-api/schemas/api/completions';

/**
 * Reads `paidTrafficCost` from a Ledger API completion, or `undefined` if the server omits it. Completion schemas
 * normalize it to a digit string (int64 JSON encoding), parsed with `BigInt` to keep precision.
 */
export function getPaidTrafficCostFromCompletion(completion: Completion): bigint | undefined {
  const raw = completion.value.paidTrafficCost;
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    return BigInt(raw);
  }
  return undefined;
}
