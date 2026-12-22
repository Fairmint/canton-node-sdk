import { z } from 'zod';
import { LedgerRfc3339TimestampSchema } from '../wire';

export const InteractiveSubmissionGetPreferredPackagesParamsSchema = z.strictObject({
  packageVettingRequirements: z
    .array(
      z.strictObject({
        parties: z.array(z.string().min(1)).min(1),
        packageName: z.string().min(1),
      })
    )
    .min(1),
  synchronizerId: z.string().min(1).optional(),
  vettingValidAt: LedgerRfc3339TimestampSchema.optional(),
});

export type InteractiveSubmissionGetPreferredPackagesParams = z.infer<
  typeof InteractiveSubmissionGetPreferredPackagesParamsSchema
>;
