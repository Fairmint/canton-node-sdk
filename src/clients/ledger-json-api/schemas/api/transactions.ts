import { z } from 'zod';

export const CreateContractResponseSchema = z
  .object({
    contractId: z.string(),
    updateId: z.string(),
  })
  .strict();

export type CreateContractResponse = z.infer<typeof CreateContractResponseSchema>;
