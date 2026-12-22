/**
 * Reading a mint or a burn back out of the transaction that performed it.
 *
 * `BurnMintFactory_BurnMint`'s result names the holdings it created in `outputCids`. Create events cannot say which
 * output each contract was, so they are read only when the caller opts in for a registry that mints outside the
 * factory.
 */

import {
  findExercisedEvent,
  findCreatedContractIds,
  getTransactionUpdateId,
  requireTransactionUpdateId,
} from '../../parsers/event-parser';
import { TokenStandardV1Choice } from './constants';
import { TokenStandardV1ResultError, TokenStandardV1ResultErrorCode } from './errors';
import { requireContractIds, requireResultRecord } from './result';

export interface TokenStandardV1BurnMintResult {
  readonly updateId: string;
  /** `Holding` interface contract ids, one per output, in the order the outputs were given. Empty for a pure burn. */
  readonly outputHoldingCids: string[];
}

/**
 * The result of the burn-mint in this transaction: a mint's new holdings, or an empty list for a burn. Also finds a
 * burn-mint that was exercised as a child of another choice, which is how a redeem's burn is confirmed.
 */
export function parseBurnMintResult(transaction: unknown): TokenStandardV1BurnMintResult {
  const result = requireResultRecord(transaction, TokenStandardV1Choice.burnMint);
  return {
    updateId: requireTransactionUpdateId(transaction),
    outputHoldingCids: requireContractIds(result['outputCids'], 'outputCids'),
  };
}

export interface ParseMintedHoldingsOptions {
  /**
   * Registry-specific choices that mint without going through the burn-mint factory, such as an admin recovery's
   * `BurnHoldingEnforcement`, which returns contract ids of the concrete template rather than a burn-mint result.
   * Required together with `holdingTemplate` to enable the create-event fallback, which then runs only when the
   * transaction exercised one of these.
   */
  readonly mintingChoices?: readonly string[];
  /**
   * Template of the concrete holding contract, narrowing the fallback's create events to it. Matched
   * package-agnostically, so `Module:Template`, `Template`, or a fully qualified id all work. Required together with
   * `mintingChoices` to enable the create-event fallback.
   */
  readonly holdingTemplate?: string;
}

/**
 * The holdings a mint created, from `BurnMintFactory_BurnMint`'s `outputCids`.
 *
 * Create events are never read on their own, since a sender's change could then be taken for minted supply. A caller
 * whose registry mints outside the factory opts into that fallback by naming both `mintingChoices` and
 * `holdingTemplate`; without both, a transaction carrying no burn-mint result throws.
 */
export function parseMintedHoldings(transaction: unknown, options: ParseMintedHoldingsOptions = {}): string[] {
  if (findExercisedEvent(transaction, TokenStandardV1Choice.burnMint)) {
    const result = requireResultRecord(transaction, TokenStandardV1Choice.burnMint);
    return requireContractIds(result['outputCids'], 'outputCids');
  }

  const { mintingChoices, holdingTemplate } = options;
  const canFallback =
    Array.isArray(mintingChoices) &&
    mintingChoices.length > 0 &&
    typeof holdingTemplate === 'string' &&
    holdingTemplate.length > 0;
  if (!canFallback) {
    throw new TokenStandardV1ResultError(
      TokenStandardV1ResultErrorCode.RESULT_NOT_FOUND,
      `The transaction contains no ${TokenStandardV1Choice.burnMint} exercise, so it minted nothing. Name mintingChoices and holdingTemplate to read a registry-specific mint from the create events instead.`,
      { choice: TokenStandardV1Choice.burnMint, updateId: getTransactionUpdateId(transaction) }
    );
  }
  if (!findExercisedEvent(transaction, mintingChoices)) {
    throw new TokenStandardV1ResultError(
      TokenStandardV1ResultErrorCode.RESULT_NOT_FOUND,
      `The transaction contains neither a ${TokenStandardV1Choice.burnMint} exercise nor any of these minting choices: ${mintingChoices.join(', ')}.`,
      { choices: [TokenStandardV1Choice.burnMint, ...mintingChoices], updateId: getTransactionUpdateId(transaction) }
    );
  }

  return findCreatedContractIds(transaction, holdingTemplate);
}
