import { z } from 'zod';
import { createApiOperation } from '../../../../../core';
import type { paths } from '../../../openapi';

const endpoint = '/v2/commands/command-completions';

export const CommandCompletionsParamsSchema = z.object({
  /** Empty: every party's completions, of every user (needs `CanReadAsAnyParty`). */
  parties: z.array(z.string()),
  beginExclusive: z.number(),
  limit: z.number().optional(),
  streamIdleTimeoutMs: z.number().optional(),
});

export type CommandCompletionsParams = z.infer<typeof CommandCompletionsParamsSchema>;
export type CommandCompletionsRequest = paths[typeof endpoint]['post']['requestBody']['content']['application/json'];
export type CommandCompletionsResponse =
  paths[typeof endpoint]['post']['responses']['200']['content']['application/json'];

/**
 * Lists command completions over **HTTP** POST `/v2/commands/command-completions` (`GetCompletions`, Canton 3.5.7+): a
 * bounded batch from `beginExclusive`, of every user, filtered by `parties` only (none: every completion).
 *
 * The participant answers `413` past its `http-list-max-elements-limit`, so keep `limit` at or below it.
 */
export const CommandCompletions = createApiOperation<CommandCompletionsParams, CommandCompletionsResponse>({
  paramsSchema: CommandCompletionsParamsSchema,
  method: 'POST',
  requestSemantics: 'read',
  buildUrl: (params, apiUrl) => {
    const url = new URL(`${apiUrl}${endpoint}`);
    if (params.limit !== undefined) {
      url.searchParams.set('limit', params.limit.toString());
    }
    if (params.streamIdleTimeoutMs !== undefined) {
      url.searchParams.set('stream_idle_timeout_ms', params.streamIdleTimeoutMs.toString());
    }
    return url.toString();
  },
  buildRequestData: (params): CommandCompletionsRequest => ({
    parties: params.parties,
    beginExclusive: params.beginExclusive,
  }),
});
