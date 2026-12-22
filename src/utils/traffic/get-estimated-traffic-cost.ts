import { type InteractiveSubmissionPrepareResponse } from '../../clients/ledger-json-api/schemas/api/interactive-submission';
import {
  calculateTrafficCostInCents,
  calculateTrafficCostInDollars,
  type TrafficCostEstimate,
  UPDATE_CONFIRMATION_OVERHEAD_BYTES,
} from './types';

/**
 * Extracts the traffic cost estimate from an `interactiveSubmissionPrepare` response: request, response and total
 * bytes, the total with ~5KB overhead for update confirmation, and the cost in cents and dollars at $60/MB.
 *
 * @example
 *   ```typescript
 *   const cost = getEstimatedTrafficCost(prepared);
 *   if (cost) console.log(`${cost.totalCostWithOverhead} bytes, $${cost.costInDollars.toFixed(2)}`);
 *   ```;
 *
 * @returns The traffic cost estimate, or `undefined` if the response does not include one
 */
export function getEstimatedTrafficCost(
  preparedTransaction: InteractiveSubmissionPrepareResponse
): TrafficCostEstimate | undefined {
  const { costEstimation } = preparedTransaction;

  if (!costEstimation) {
    return undefined;
  }

  const totalCost = costEstimation.totalTrafficCostEstimation;
  const totalCostWithOverhead = totalCost + UPDATE_CONFIRMATION_OVERHEAD_BYTES;

  return {
    requestCost: costEstimation.confirmationRequestTrafficCostEstimation,
    responseCost: costEstimation.confirmationResponseTrafficCostEstimation,
    totalCost,
    totalCostWithOverhead,
    costInCents: calculateTrafficCostInCents(totalCostWithOverhead),
    costInDollars: calculateTrafficCostInDollars(totalCostWithOverhead),
    estimatedAt: costEstimation.estimationTimestamp,
  };
}
