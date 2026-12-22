import { z } from 'zod';
import { LedgerRfc3339TimestampSchema } from '../wire';

export const ListPackagesResponseSchema = z.object({
  packageIds: z.array(z.string()),
});

export const GetPackageStatusResponseSchema = z.object({
  packageStatus: z.string(),
});

export const PackageReferenceSchema = z.strictObject({
  packageId: z.string().min(1),
  packageName: z.string().min(1),
  packageVersion: z.string().min(1),
});

export const PackageVettingRequirementSchema = z.strictObject({
  parties: z.array(z.string().min(1)).min(1),
  packageName: z.string().min(1),
});

export const GetPreferredPackagesRequestSchema = z.strictObject({
  packageVettingRequirements: z.array(PackageVettingRequirementSchema).min(1),
  synchronizerId: z.string().min(1).optional(),
  vettingValidAt: LedgerRfc3339TimestampSchema.optional(),
});

export const GetPreferredPackagesResponseSchema = z.strictObject({
  packageReferences: z.array(PackageReferenceSchema).min(1),
  synchronizerId: z.string().min(1),
});

export type ListPackagesResponse = z.infer<typeof ListPackagesResponseSchema>;
export type GetPackageStatusResponse = z.infer<typeof GetPackageStatusResponseSchema>;
export type PackageReference = z.infer<typeof PackageReferenceSchema>;
export type PackageVettingRequirement = z.infer<typeof PackageVettingRequirementSchema>;
export type GetPreferredPackagesRequest = z.infer<typeof GetPreferredPackagesRequestSchema>;
export type GetPreferredPackagesResponse = z.infer<typeof GetPreferredPackagesResponseSchema>;
