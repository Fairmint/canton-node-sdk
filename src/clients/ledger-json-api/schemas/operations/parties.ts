import { z } from 'zod';
import { NonEmptyStringSchema } from './base';

export const ListKnownPartiesParamsSchema = z.object({
  pageSize: z.number().int().positive().optional(),
  pageToken: z.string().optional(),
});

export const AllocatePartyParamsSchema = z.object({
  partyIdHint: z.string().optional(),
  localMetadata: z
    .object({
      resourceVersion: z.string(),
      annotations: z.record(z.string(), z.string()),
    })
    .optional(),
  identityProviderId: z.string().optional(),
  synchronizerId: z.string().optional(),
  /** User to grant rights to. */
  userId: z.string().optional(),
});

export const GetParticipantIdParamsSchema = z.void();

export const GetPartyDetailsParamsSchema = z.object({
  party: NonEmptyStringSchema,
  identityProviderId: z.string().optional(),
  parties: z.array(z.string()).optional(),
});

export const UpdatePartyDetailsParamsSchema = z.object({
  party: NonEmptyStringSchema,
  partyDetails: z.object({
    party: z.string(),
    isLocal: z.boolean(),
    localMetadata: z
      .object({
        resourceVersion: z.string(),
        annotations: z.record(z.string(), z.string()),
      })
      .optional(),
    identityProviderId: z.string().optional(),
  }),
  updateMask: z.object({
    paths: z.array(z.string()),
  }),
});

export type ListKnownPartiesParams = z.infer<typeof ListKnownPartiesParamsSchema>;
export type AllocatePartyParams = z.infer<typeof AllocatePartyParamsSchema>;
export type GetParticipantIdParams = z.infer<typeof GetParticipantIdParamsSchema>;
export type GetPartyDetailsParams = z.infer<typeof GetPartyDetailsParamsSchema>;
export type UpdatePartyDetailsParams = z.infer<typeof UpdatePartyDetailsParamsSchema>;
