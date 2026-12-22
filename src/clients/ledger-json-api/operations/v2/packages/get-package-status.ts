import { z } from 'zod';
import { createApiOperation } from '../../../../../core';
import { type GetPackageStatusResponse } from '../../../schemas/api';

export const GetPackageStatusParamsSchema = z.object({
  packageId: z.string(),
});

export type GetPackageStatusParams = z.infer<typeof GetPackageStatusParamsSchema>;

/**
 * Get the status of a specific package
 *
 * @example
 *   ```typescript
 *   const status = await client.getPackageStatus({
 *   packageId: 'package-123'
 *   });
 *   ```;
 */
export const GetPackageStatus = createApiOperation<GetPackageStatusParams, GetPackageStatusResponse>({
  paramsSchema: GetPackageStatusParamsSchema,
  method: 'GET',
  buildUrl: (params: GetPackageStatusParams, apiUrl: string) => `${apiUrl}/v2/packages/${params.packageId}/status`,
});
