import { z } from 'zod';
import { createApiOperation } from '../../../../../../../../core';
import type { paths } from '../../../../../../../../generated/token-standard/splice-api-token-transfer-instruction-v1/openapi/transfer-instruction-v1';
import { RecordSchema } from '../../../../../../../ledger-json-api/schemas/base';

type ApiPath = '/registry/transfer-instruction/v1/transfer-factory';

const endpoint = '/api/validator/v0/scan-proxy/registry/transfer-instruction/v1/transfer-factory';

export const GetTransferFactoryParamsSchema = z.object({
  /** Arguments of the `TransferFactory_Transfer` choice. */
  choiceArguments: RecordSchema,
  excludeDebugFields: z.boolean().optional(),
});

export type GetTransferFactoryParams = z.infer<typeof GetTransferFactoryParamsSchema>;
export type GetTransferFactoryRequest = paths[ApiPath]['post']['requestBody']['content']['application/json'];
export type GetTransferFactoryResponse = paths[ApiPath]['post']['responses']['200']['content']['application/json'];

/**
 * Get the factory and choice context for executing a direct transfer
 *
 * @example
 *   ```typescript
 *   const factory = await client.getTransferFactory({ choiceArguments: { /* choice arguments *\/ } });
 *   ```;
 */
export const GetTransferFactory = createApiOperation<GetTransferFactoryParams, GetTransferFactoryResponse>({
  paramsSchema: GetTransferFactoryParamsSchema,
  method: 'POST',
  requestSemantics: 'read',
  buildUrl: (_params: GetTransferFactoryParams, apiUrl: string) => `${apiUrl}${endpoint}`,
  buildRequestData: (params: GetTransferFactoryParams) => ({
    choiceArguments: params.choiceArguments,
    excludeDebugFields: params.excludeDebugFields ?? false,
  }),
});
