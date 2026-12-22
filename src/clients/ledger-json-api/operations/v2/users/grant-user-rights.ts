import { type z } from 'zod';
import { createApiOperation } from '../../../../../core';
import type { paths } from '../../../openapi';
import { GrantUserRightsParamsSchema } from '../../../schemas/operations';

type Endpoint = '/v2/users/{user-id}/rights';

export type GrantUserRightsParams = z.infer<typeof GrantUserRightsParamsSchema>;

export type GrantUserRightsResponse = paths[Endpoint]['post']['responses']['200']['content']['application/json'];

export const GrantUserRights = createApiOperation<GrantUserRightsParams, GrantUserRightsResponse>({
  paramsSchema: GrantUserRightsParamsSchema,
  method: 'POST',
  buildUrl: (params, apiUrl) => `${apiUrl}/v2/users/${encodeURIComponent(params.userId)}/rights`,
  // Canton expects userId both in the URL path (encoded) and in the body (as given). An empty identityProviderId is the
  // default identity provider; an identity-provider admin passes its own.
  buildRequestData: (params) => ({
    ...params,
    identityProviderId: params.identityProviderId ?? '',
  }),
});
