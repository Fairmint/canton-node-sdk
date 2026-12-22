import { type CostEstimation } from '../../clients/ledger-json-api/schemas/api/interactive-submission';

/** Default overhead in bytes (5KB) added to the base traffic cost for update confirmation messages. */
export const UPDATE_CONFIRMATION_OVERHEAD_BYTES = 5 * 1024;

/** Default price per megabyte of traffic in cents. Based on $60/MB = 6000 cents/MB. */
export const DEFAULT_PRICE_PER_MB_CENTS = 6000;

export interface TrafficCostEstimate {
  /** Estimated traffic cost of the confirmation request (bytes). */
  readonly requestCost: number;
  /** Estimated traffic cost of the confirmation response (bytes). */
  readonly responseCost: number;
  /** Total estimated traffic cost (request + response) in bytes. */
  readonly totalCost: number;
  /** Total cost including update confirmation overhead (bytes). */
  readonly totalCostWithOverhead: number;
  /** Estimated cost in cents (based on $60/MB pricing). */
  readonly costInCents: number;
  /** Estimated cost in dollars (based on $60/MB pricing). */
  readonly costInDollars: number;
  /** Timestamp when estimation was made (ISO 8601). */
  readonly estimatedAt: string;
}

/** Current traffic status for a participant/member. */
export interface TrafficStatus {
  /** Total traffic consumed on the synchronizer. */
  readonly consumed: number;
  /** Current traffic limit. */
  readonly limit: number;
  /** Total traffic purchased (may exceed limit while purchase is pending). */
  readonly purchased: number;
}

/**
 * Cost in cents of a number of bytes: `pricePerMBCents * bytes / (1024 * 1024)`, so 55KB at $60/MB is ~322 cents.
 *
 * @param pricePerMBCents - Price per MB in cents (default: 6000 = $60/MB)
 */
export function calculateTrafficCostInCents(
  bytes: number,
  pricePerMBCents: number = DEFAULT_PRICE_PER_MB_CENTS
): number {
  return (pricePerMBCents * bytes) / (1024 * 1024);
}

/**
 * Cost in dollars of a number of bytes; 55KB at $60/MB is ~$3.22.
 *
 * @param pricePerMBCents - Price per MB in cents (default: 6000 = $60/MB)
 */
export function calculateTrafficCostInDollars(
  bytes: number,
  pricePerMBCents: number = DEFAULT_PRICE_PER_MB_CENTS
): number {
  return calculateTrafficCostInCents(bytes, pricePerMBCents) / 100;
}

export type { CostEstimation };
