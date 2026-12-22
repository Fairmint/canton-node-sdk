import { type DisclosedContract } from '../../clients/ledger-json-api/schemas';
import {
  type GetOpenAndIssuingMiningRoundsResponse,
  type IssuingMiningRound,
  type OpenMiningRound,
} from '../../clients/validator-api/schemas/api';
import { OperationError, OperationErrorCode } from '../../core/errors';
import { type OperationExecuteOptions } from '../../core/operations';

export interface MiningRoundClient {
  getOpenAndIssuingMiningRounds: (
    options?: OperationExecuteOptions<void>
  ) => Promise<GetOpenAndIssuingMiningRoundsResponse>;
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getRoundNumber(miningRound: OpenMiningRound): number {
  return miningRound.contract.payload.round_number;
}

function findLatestMiningRound(openMiningRounds: OpenMiningRound[]): OpenMiningRound | null {
  if (openMiningRounds.length === 0) return null;

  const sorted = openMiningRounds.sort((a, b) => {
    const roundA = getRoundNumber(a);
    const roundB = getRoundNumber(b);
    return roundB - roundA;
  });

  return sorted[0] ?? null;
}

export interface MiningRoundContext {
  readonly openMiningRound: string;
  /** Contract information (for disclosed contracts) of the open mining round. */
  readonly openMiningRoundContract: DisclosedContract;
  /** Issuing mining rounds formatted for command arguments. */
  readonly issuingMiningRounds: ReadonlyArray<{ readonly round: number; readonly contractId: string }>;
}

/**
 * Finds the latest mining round that is currently open (`opensAt` is in the past).
 *
 * @throws Error if no mining round has opened
 */
export async function getCurrentMiningRoundContext(
  validatorClient: MiningRoundClient,
  options?: OperationExecuteOptions<void>
): Promise<MiningRoundContext> {
  const miningRoundsResponse: GetOpenAndIssuingMiningRoundsResponse =
    await validatorClient.getOpenAndIssuingMiningRounds(options);

  const now = new Date();
  const validOpenRounds = miningRoundsResponse.open_mining_rounds.filter((round) => {
    try {
      const opensAtRaw = round.contract.payload.opensAt;
      if (!opensAtRaw) return false;
      const opensAt = new Date(opensAtRaw);
      return opensAt <= now;
    } catch {
      return false;
    }
  });

  if (validOpenRounds.length === 0) {
    throw new OperationError(
      'No open mining rounds found with opensAt <= now',
      OperationErrorCode.MINING_ROUND_NOT_FOUND,
      { totalRounds: miningRoundsResponse.open_mining_rounds.length, filterTime: now.toISOString() }
    );
  }

  const lastOpenRound = validOpenRounds[validOpenRounds.length - 1];

  if (!lastOpenRound) {
    throw new OperationError('No valid open mining round found', OperationErrorCode.MINING_ROUND_NOT_FOUND, {
      validRoundsCount: validOpenRounds.length,
    });
  }

  const openMiningRoundContract: DisclosedContract = {
    contractId: lastOpenRound.contract.contract_id,
    templateId: lastOpenRound.contract.template_id,
    createdEventBlob: lastOpenRound.contract.created_event_blob,
    synchronizerId: lastOpenRound.domain_id,
  };

  const issuingMiningRounds = miningRoundsResponse.issuing_mining_rounds.map((round: IssuingMiningRound) => ({
    round: round.round_number,
    contractId: round.contract_id,
  }));

  return {
    openMiningRound: openMiningRoundContract.contractId,
    openMiningRoundContract,
    issuingMiningRounds,
  };
}

/** The synchronizer (domain) id of the current mining round. Throws as {@link getCurrentMiningRoundContext} does. */
export async function getCurrentMiningRoundDomainId(
  validatorClient: MiningRoundClient,
  options?: OperationExecuteOptions<void>
): Promise<string> {
  const miningRoundContext = await getCurrentMiningRoundContext(validatorClient, options);
  return miningRoundContext.openMiningRoundContract.synchronizerId;
}

/**
 * The number of the latest open mining round.
 *
 * @throws Error if there are no open mining rounds
 */
export async function getCurrentRoundNumber(validatorClient: MiningRoundClient): Promise<number> {
  const miningRoundsResponse = await validatorClient.getOpenAndIssuingMiningRounds();
  const currentOpenMiningRounds = miningRoundsResponse.open_mining_rounds;

  if (currentOpenMiningRounds.length === 0) {
    throw new OperationError('No open mining rounds found', OperationErrorCode.MINING_ROUND_NOT_FOUND);
  }

  const latestRound = findLatestMiningRound(currentOpenMiningRounds);
  if (!latestRound) {
    throw new OperationError('No valid mining rounds found', OperationErrorCode.MINING_ROUND_NOT_FOUND, {
      roundsCount: currentOpenMiningRounds.length,
    });
  }

  return getRoundNumber(latestRound);
}

/**
 * Waits until the current mining round changes.
 *
 * @param maxWaitTime Maximum time to wait in milliseconds (default: 20 minutes)
 */
export async function waitForRoundChange(
  validatorClient: MiningRoundClient,
  maxWaitTime: number = 20 * 60 * 1000
): Promise<void> {
  const startTime = Date.now();
  const checkInterval = 20000; // milliseconds

  const initialRoundNumber = await getCurrentRoundNumber(validatorClient);

  while (Date.now() - startTime < maxWaitTime) {
    try {
      const miningRoundsResponse = await validatorClient.getOpenAndIssuingMiningRounds();
      const currentOpenMiningRounds = miningRoundsResponse.open_mining_rounds;

      if (currentOpenMiningRounds.length === 0) {
        await sleep(checkInterval);
        continue;
      }

      const latestRound = findLatestMiningRound(currentOpenMiningRounds);
      if (!latestRound) {
        await sleep(checkInterval);
        continue;
      }

      const currentRoundNumber = getRoundNumber(latestRound);
      process.stdout.write('.');

      if (currentRoundNumber > initialRoundNumber) {
        return;
      }

      await sleep(checkInterval);
    } catch {
      await sleep(checkInterval);
    }
  }

  throw new OperationError(
    `Timeout waiting for mining round to change from ${initialRoundNumber} after ${maxWaitTime / 1000} seconds`,
    OperationErrorCode.MINING_ROUND_NOT_FOUND,
    { initialRoundNumber, maxWaitTimeMs: maxWaitTime }
  );
}
