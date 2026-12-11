import { type ValidatorApiClient } from '../../clients/validator-api';
import { OperationError, OperationErrorCode } from '../../core/errors';
import { isRecord } from '../../core/utils';

/** Internal helper, deliberately not re-exported from the package root. */
export async function readDsoPartyId(validatorClient: ValidatorApiClient): Promise<string> {
  const response: unknown = await validatorClient.getDsoPartyId();
  const dsoPartyId = isRecord(response) ? response['dso_party_id'] : undefined;
  if (typeof dsoPartyId !== 'string' || !dsoPartyId.trim()) {
    throw new OperationError('Canton validator did not return the DSO party id', OperationErrorCode.TRANSACTION_FAILED);
  }
  return dsoPartyId.trim();
}
