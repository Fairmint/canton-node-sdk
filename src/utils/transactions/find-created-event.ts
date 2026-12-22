import type { SubmitAndWaitForTransactionResponse } from '../../clients/ledger-json-api/operations/v2/commands/submit-and-wait-for-transaction';
import { isCreatedEventEntry, type TransactionCreatedEvent } from '../contracts/findCreatedEvent';

/**
 * Finds the first contract created by a transaction whose template name (the part after the last colon, e.g.
 * `FeaturedAppActivityMarker`) equals `templateName`, given without module or package.
 */
export function findCreatedEventByTemplateName(
  response: SubmitAndWaitForTransactionResponse,
  templateName: string
): TransactionCreatedEvent | undefined {
  for (const event of response.transaction.events) {
    if (!isCreatedEventEntry(event)) continue;
    if (event.CreatedEvent.templateId.split(':').pop() === templateName) {
      return event.CreatedEvent;
    }
  }

  return undefined;
}
