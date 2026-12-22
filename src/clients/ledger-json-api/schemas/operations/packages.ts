import { z } from 'zod';
import { NonEmptyStringSchema } from './base';

export const ListPackagesParamsSchema = z.void();

export const GetPackageStatusParamsSchema = z.object({
  packageId: NonEmptyStringSchema,
});

export const GetPreferredPackagesParamsSchema = z.object({
  packageVettingRequirements: z.array(
    z.object({
      parties: z.array(z.string()),
      packageName: z.string(),
    })
  ),
  synchronizerId: z.string().optional(),
  vettingValidAt: z.string().optional(),
});

export type ListPackagesParams = z.infer<typeof ListPackagesParamsSchema>;
export type GetPackageStatusParams = z.infer<typeof GetPackageStatusParamsSchema>;
export type GetPreferredPackagesParams = z.infer<typeof GetPreferredPackagesParamsSchema>;
