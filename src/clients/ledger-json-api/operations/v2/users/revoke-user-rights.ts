import { type z } from 'zod';
import { createApiOperation } from '../../../../../core';
import type { paths } from '../../../openapi';
import { RevokeUserRightsParamsSchema } from '../../../schemas/operations';

type Endpoint = '/v2/users/{user-id}/rights';

export type RevokeUserRightsParams = z.infer<typeof RevokeUserRightsParamsSchema>;

export type RevokeUserRightsResponse = paths[Endpoint]['patch']['responses']['200']['content']['application/json'];

export const RevokeUserRights = createApiOperation<RevokeUserRightsParams, RevokeUserRightsResponse>({
  paramsSchema: RevokeUserRightsParamsSchema,
  method: 'PATCH',
  buildUrl: (params, apiUrl) => `${apiUrl}/v2/users/${encodeURIComponent(params.userId)}/rights`,
  // Empty string: the default identity provider.
  buildRequestData: (params) => ({
    ...params,
    identityProviderId: '',
  }),
});
