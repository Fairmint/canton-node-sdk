import { randomUUID } from 'node:crypto';
import { type LedgerJsonApiClient } from '../../clients/ledger-json-api';
import { type InteractiveSubmissionPrepareRequest } from '../../clients/ledger-json-api/schemas/api/interactive-submission';
import { getEstimatedTrafficCost } from './get-estimated-traffic-cost';
import { type TrafficCostEstimate } from './types';

export interface EstimateTrafficCostOptions {
  readonly ledgerClient: LedgerJsonApiClient;
  readonly commands: InteractiveSubmissionPrepareRequest['commands'];
  /** Synchronizer/domain ID where the transaction will be submitted. */
  readonly synchronizerId: string;
  /** Hashing scheme used to prepare the bytes whose traffic cost is estimated. */
  readonly hashingSchemeVersion: NonNullable<InteractiveSubmissionPrepareRequest['hashingSchemeVersion']>;
  /** Parties to act as. Defaults to the ledger client's configured party. */
  readonly actAs?: readonly string[];
  readonly readAs?: readonly string[];
  /** User ID. Defaults to the ledger client's configured user. */
  readonly userId?: string;
  readonly disclosedContracts?: InteractiveSubmissionPrepareRequest['disclosedContracts'];
  readonly packageIdSelectionPreference?: InteractiveSubmissionPrepareRequest['packageIdSelectionPreference'];
}

/**
 * Estimates the traffic cost of a set of commands by preparing the transaction without executing it.
 *
 * @example
 *   ```typescript
 *   const estimate = await estimateTrafficCost({
 *     ledgerClient: canton.ledger,
 *     commands,
 *     synchronizerId: 'global-domain::1234...',
 *     hashingSchemeVersion: 'HASHING_SCHEME_VERSION_V3',
 *   });
 *   ```;
 *
 * @returns The traffic cost estimate, or `undefined` if the participant does not return one
 */
export async function estimateTrafficCost(
  options: EstimateTrafficCostOptions
): Promise<TrafficCostEstimate | undefined> {
  const {
    ledgerClient,
    commands,
    synchronizerId,
    hashingSchemeVersion,
    actAs,
    readAs = [],
    userId,
    disclosedContracts,
    packageIdSelectionPreference = [],
  } = options;

  const resolvedUserId = userId ?? ledgerClient.getUserId();
  if (!resolvedUserId) {
    throw new Error('userId is required: provide it in options or configure it on the ledger client');
  }

  const resolvedPartyId = ledgerClient.getPartyId();
  const resolvedActAsValues = actAs ? [...actAs] : resolvedPartyId ? [resolvedPartyId] : [];
  const firstActAs = resolvedActAsValues[0];
  if (!firstActAs) {
    throw new Error('actAs is required: provide it in options or configure partyId on the ledger client');
  }
  const resolvedActAs: InteractiveSubmissionPrepareRequest['actAs'] = [firstActAs, ...resolvedActAsValues.slice(1)];

  const commandId = randomUUID();

  const prepared = await ledgerClient.interactiveSubmissionPrepare({
    commands,
    commandId,
    userId: resolvedUserId,
    actAs: resolvedActAs,
    readAs: [...readAs],
    synchronizerId,
    hashingSchemeVersion,
    verboseHashing: false,
    packageIdSelectionPreference,
    ...(disclosedContracts !== undefined ? { disclosedContracts } : {}),
  });

  return getEstimatedTrafficCost(prepared);
}
