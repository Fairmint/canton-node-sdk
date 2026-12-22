import { createApiOperation } from '../../../../../core';
import {
  createGetContractByIdResponseSchema,
  GetContractByIdRequestSchema,
  type GetContractByIdRequest,
  type GetContractByIdResponse,
} from '../../../schemas/api/contracts';

const endpoint = '/v2/contracts/contract-by-id' as const;

export type GetContractByIdParams = GetContractByIdRequest;

/**
 * Looks up current contract data by contract ID.
 *
 * A semantic read despite being a POST: callers may opt into the same read retry strategies as GET operations.
 *
 * The service synthesizes event metadata with no ledger-event meaning, so the SDK removes `offset`, `nodeId`,
 * `createdEventBlob`, `interfaceViews` and `acsDelta` from the response. Do not use this endpoint for contracts
 * imported through party replication or repair.
 */
export const GetContractById = createApiOperation<GetContractByIdParams, GetContractByIdResponse>({
  paramsSchema: GetContractByIdRequestSchema,
  responseSchema: createGetContractByIdResponseSchema,
  method: 'POST',
  requestSemantics: 'read',
  buildUrl: (_params, apiUrl) => `${apiUrl}${endpoint}`,
  buildRequestData: (params) => params,
});
