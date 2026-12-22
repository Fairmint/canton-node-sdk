import { z } from 'zod';

export const SubmitResponseSchema = z
  .object({
    // Empty object as per OpenAPI spec
  })
  .strict();

export type SubmitResponse = z.infer<typeof SubmitResponseSchema>;
