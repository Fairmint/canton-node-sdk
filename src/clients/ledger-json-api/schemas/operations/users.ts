import { z } from 'zod';
import type { components } from '../../openapi';
import { NonEmptyStringSchema } from './base';

/** A user right's `Kind` in Ledger API 3.7: one right, its fields under `value`. */
const UserRightKindSchema: z.ZodType<components['schemas']['Kind']> = z.union([
  z.object({ CanActAs: z.object({ value: z.object({ party: z.string() }) }) }),
  z.object({ CanActAsAnyParty: z.object({ value: z.object({}) }) }),
  z.object({ CanExecuteAs: z.object({ value: z.object({ party: z.string() }) }) }),
  z.object({ CanExecuteAsAnyParty: z.object({ value: z.object({}) }) }),
  z.object({ CanReadAs: z.object({ value: z.object({ party: z.string() }) }) }),
  z.object({ CanReadAsAnyParty: z.object({ value: z.object({}) }) }),
  z.object({ Empty: z.object({}) }),
  z.object({ IdentityProviderAdmin: z.object({ value: z.object({}) }) }),
  z.object({ ParticipantAdmin: z.object({ value: z.object({}) }) }),
]);

export const ListUsersParamsSchema = z.object({
  pageSize: z.number().int().positive().optional(),
  pageToken: z.string().optional(),
});

export const CreateUserParamsSchema = z.object({
  user: z.object({
    id: z.string(),
    primaryParty: z.string().optional(),
    isDeactivated: z.boolean(),
    metadata: z
      .object({
        resourceVersion: z.string(),
        annotations: z.record(z.string(), z.string()),
      })
      .optional(),
  }),
  rights: z
    .array(
      z.object({
        kind: UserRightKindSchema,
      })
    )
    .optional(),
});

export const GetUserParamsSchema = z.object({
  userId: NonEmptyStringSchema,
});

export const DeleteUserParamsSchema = z.object({
  userId: NonEmptyStringSchema,
});

export const UpdateUserParamsSchema = z.object({
  userId: NonEmptyStringSchema,
  user: z.object({
    id: z.string(),
    primaryParty: z.string().optional(),
    isDeactivated: z.boolean(),
    metadata: z
      .object({
        resourceVersion: z.string(),
        annotations: z.record(z.string(), z.string()),
      })
      .optional(),
  }),
  updateMask: z.object({
    paths: z.array(z.string()),
  }),
});

export const ListUserRightsParamsSchema = z.object({
  userId: NonEmptyStringSchema,
  /** The user's identity provider; omitted or empty: the default identity provider. */
  identityProviderId: z.string().optional(),
});

export const GrantUserRightsParamsSchema = z.object({
  userId: NonEmptyStringSchema,
  /** The user's identity provider; omitted or empty: the default identity provider. */
  identityProviderId: z.string().optional(),
  rights: z
    .array(
      z.object({
        kind: UserRightKindSchema,
      })
    )
    .optional(),
});

export const RevokeUserRightsParamsSchema = z.object({
  userId: NonEmptyStringSchema,
  rights: z
    .array(
      z.object({
        kind: UserRightKindSchema,
      })
    )
    .optional(),
});

export const UpdateUserIdentityProviderParamsSchema = z.object({
  userId: NonEmptyStringSchema,
  /** Current identity provider ID. */
  sourceIdentityProviderId: z.string(),
  targetIdentityProviderId: z.string(),
});

export const GetAuthenticatedUserParamsSchema = z.object({});

export type ListUsersParams = z.infer<typeof ListUsersParamsSchema>;
export type CreateUserParams = z.infer<typeof CreateUserParamsSchema>;
export type GetUserParams = z.infer<typeof GetUserParamsSchema>;
export type DeleteUserParams = z.infer<typeof DeleteUserParamsSchema>;
export type UpdateUserParams = z.infer<typeof UpdateUserParamsSchema>;
export type ListUserRightsParams = z.infer<typeof ListUserRightsParamsSchema>;
export type GrantUserRightsParams = z.infer<typeof GrantUserRightsParamsSchema>;
export type RevokeUserRightsParams = z.infer<typeof RevokeUserRightsParamsSchema>;
export type UpdateUserIdentityProviderParams = z.infer<typeof UpdateUserIdentityProviderParamsSchema>;
export type GetAuthenticatedUserParams = z.infer<typeof GetAuthenticatedUserParamsSchema>;
