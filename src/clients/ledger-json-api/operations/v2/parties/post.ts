import { z } from 'zod';
import { type BaseClient, createApiOperation } from '../../../../../core';
import type { paths } from '../../../openapi';
import { type AllocatePartyResponse } from '../../../schemas/api';

type GeneratedAllocatePartyRequest = paths['/v2/parties']['post']['requestBody']['content']['application/json'];

type AllocatePartyRequest = GeneratedAllocatePartyRequest & {
  synchronizerId: string;
  userId: string;
};

export const AllocatePartyParamsSchema = z.object({
  partyIdHint: z.string(),
  identityProviderId: z.string(),
  synchronizerId: z.string(),
  userId: z.string(),
  localMetadata: z
    .object({
      resourceVersion: z.string(),
      annotations: z.record(z.string(), z.string()),
    })
    .optional(),
});

export type AllocatePartyParams = z.infer<typeof AllocatePartyParamsSchema>;

/**
 * Allocate a new party to the participant node
 *
 * @example
 *   ```typescript
 *   const result = await client.allocateParty({
 *     partyIdHint: 'alice',
 *     identityProviderId: 'default',
 *     synchronizerId: 'global-synchronizer',
 *     userId: 'user-123'
 *   });
 *   ```;
 */
export const AllocateParty = createApiOperation<AllocatePartyParams, AllocatePartyResponse>({
  paramsSchema: AllocatePartyParamsSchema,
  method: 'POST',
  buildUrl: (_params: AllocatePartyParams, apiUrl: string) => `${apiUrl}/v2/parties`,
  buildRequestData: (params: AllocatePartyParams, _client: BaseClient): AllocatePartyRequest => ({
    partyIdHint: params.partyIdHint,
    identityProviderId: params.identityProviderId,
    synchronizerId: params.synchronizerId,
    userId: params.userId,
    ...(params.localMetadata !== undefined ? { localMetadata: params.localMetadata } : {}),
  }),
});
