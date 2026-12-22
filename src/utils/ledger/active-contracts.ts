import { type LedgerJsonApiClient } from '../../clients';
import { ValidationError } from '../../core/errors';
import { isJsActiveContractItem } from '../contracts';
import { type ActiveContract } from './types';

export interface GetActiveContractsByTemplateParams {
  /** Parties whose view of the active contract set is read. Every party must be actable by the client's user. */
  parties: string[];
  /**
   * Template filters, in package-name form (`#<package-name>:<Module>:<Entity>`) or package-id form
   * (`<packageId>:<Module>:<Entity>`).
   */
  templateIds: string[];
  /**
   * When set, contracts on any other synchronizer are dropped: a submission pinned to one synchronizer cannot use them.
   * When omitted, contracts on every connected synchronizer are returned.
   */
  synchronizerId?: string;
  includeCreatedEventBlob?: boolean;
}

/**
 * Reads the active contracts of the given templates visible to `parties`. Entries that are not active contracts, such
 * as `JsEmpty` or malformed ones, are skipped; use {@link isJsActiveContractItem} for strict validation.
 */
export async function getActiveContractsByTemplate(
  client: LedgerJsonApiClient,
  params: GetActiveContractsByTemplateParams
): Promise<ActiveContract[]> {
  // The underlying operation replaces an empty party list with the client's default parties, which would silently read
  // as the validator party.
  if (params.parties.length === 0) {
    throw new ValidationError('getActiveContractsByTemplate requires at least one party');
  }
  const items = await client.getActiveContracts({
    parties: params.parties,
    templateIds: params.templateIds,
    ...(params.includeCreatedEventBlob !== undefined
      ? { includeCreatedEventBlob: params.includeCreatedEventBlob }
      : {}),
  });
  const contracts: ActiveContract[] = [];
  for (const item of items) {
    if (!isJsActiveContractItem(item)) continue;
    const { createdEvent, synchronizerId } = item.contractEntry.JsActiveContract;
    if (params.synchronizerId !== undefined && synchronizerId !== params.synchronizerId) continue;
    contracts.push({
      contractId: createdEvent.contractId,
      templateId: createdEvent.templateId,
      createArgument: createdEvent.createArgument,
      synchronizerId,
      ...(createdEvent.createdEventBlob ? { createdEventBlob: createdEvent.createdEventBlob } : {}),
    });
  }
  return contracts;
}
