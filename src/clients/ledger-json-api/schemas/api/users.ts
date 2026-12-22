import { z } from 'zod';
import { UpdateMaskSchema } from '../common';

export const ObjectMetaSchema = z.object({
  /** Resource version for concurrent change detection. */
  resourceVersion: z.string(),
  annotations: z.record(z.string(), z.string()),
});

export const CanActAsSchema = z.object({
  party: z.string(),
});

export const CanReadAsSchema = z.object({
  party: z.string(),
});

export const CanReadAsAnyPartySchema = z.object({});

export const IdentityProviderAdminSchema = z.object({});

export const ParticipantAdminSchema = z.object({});

export const RightKindSchema = z.union([
  z.object({ CanActAs: CanActAsSchema }),
  z.object({ CanReadAs: CanReadAsSchema }),
  z.object({ CanReadAsAnyParty: CanReadAsAnyPartySchema }),
  z.object({ Empty: z.object({}) }),
  z.object({ IdentityProviderAdmin: IdentityProviderAdminSchema }),
  z.object({ ParticipantAdmin: ParticipantAdminSchema }),
]);

export const RightSchema = z.object({
  kind: RightKindSchema,
});

export const UserSchema = z.object({
  id: z.string(),
  primaryParty: z.string().optional(),
  isDeactivated: z.boolean(),
  metadata: ObjectMetaSchema.optional(),
  identityProviderId: z.string().optional(),
});

export const PartyDetailsSchema = z.object({
  party: z.string(),
  isLocal: z.boolean(),
  localMetadata: ObjectMetaSchema.optional(),
  identityProviderId: z.string().optional(),
});

export const CreateUserRequestSchema = z.object({
  user: UserSchema,
  rights: z.array(RightSchema).optional(),
});

export const CreateUserResponseSchema = z.object({
  user: UserSchema,
});

export const UpdateUserRequestSchema = z.object({
  user: UserSchema,
  updateMask: UpdateMaskSchema,
});

export const UpdateUserResponseSchema = z.object({
  user: UserSchema,
});

export const GetUserResponseSchema = z.object({
  user: UserSchema,
});

export const ListUsersResponseSchema = z.object({
  users: z.array(UserSchema),
  nextPageToken: z.string(),
});

export const ListUserRightsResponseSchema = z.object({
  rights: z.array(RightSchema),
});

export const GrantUserRightsRequestSchema = z.object({
  userId: z.string(),
  rights: z.array(RightSchema).optional(),
  /** Empty or omitted: the default identity provider. */
  identityProviderId: z.string().optional(),
});

export const GrantUserRightsResponseSchema = z.object({
  newlyGrantedRights: z.array(RightSchema),
});

export const RevokeUserRightsRequestSchema = z.object({
  userId: z.string(),
  rights: z.array(RightSchema).optional(),
  /** Empty or omitted: the default identity provider. */
  identityProviderId: z.string().optional(),
});

export const RevokeUserRightsResponseSchema = z.object({
  newlyRevokedRights: z.array(RightSchema),
});

export const UpdateUserIdentityProviderIdRequestSchema = z.object({
  userId: z.string(),
  sourceIdentityProviderId: z.string(),
  targetIdentityProviderId: z.string(),
});

export const UpdateUserIdentityProviderIdResponseSchema = z.object({});

export const DeleteUserResponseSchema = z.object({});

export const AllocatePartyRequestSchema = z.object({
  partyIdHint: z.string().optional(),
  localMetadata: ObjectMetaSchema.optional(),
  identityProviderId: z.string().optional(),
  synchronizerId: z.string().optional(),
  /** User to grant rights to. */
  userId: z.string().optional(),
});

export const AllocatePartyResponseSchema = z.object({
  partyDetails: PartyDetailsSchema,
});

export const UpdatePartyDetailsRequestSchema = z.object({
  partyDetails: PartyDetailsSchema,
  updateMask: UpdateMaskSchema,
});

export const UpdatePartyDetailsResponseSchema = z.object({
  partyDetails: PartyDetailsSchema,
});

export const ListKnownPartiesResponseSchema = z.object({
  partyDetails: z.array(PartyDetailsSchema),
  nextPageToken: z.string(),
});

export const GetPartiesResponseSchema = z.object({
  partyDetails: z.array(PartyDetailsSchema),
});

export const GetParticipantIdResponseSchema = z.object({
  participantId: z.string(),
});

export type ObjectMeta = z.infer<typeof ObjectMetaSchema>;
export type CanActAs = z.infer<typeof CanActAsSchema>;
export type CanReadAs = z.infer<typeof CanReadAsSchema>;
export type CanReadAsAnyParty = z.infer<typeof CanReadAsAnyPartySchema>;
export type IdentityProviderAdmin = z.infer<typeof IdentityProviderAdminSchema>;
export type ParticipantAdmin = z.infer<typeof ParticipantAdminSchema>;
export type RightKind = z.infer<typeof RightKindSchema>;
export type Right = z.infer<typeof RightSchema>;
export type User = z.infer<typeof UserSchema>;
export type PartyDetails = z.infer<typeof PartyDetailsSchema>;
export type CreateUserRequest = z.infer<typeof CreateUserRequestSchema>;
export type CreateUserResponse = z.infer<typeof CreateUserResponseSchema>;
export type UpdateUserRequest = z.infer<typeof UpdateUserRequestSchema>;
export type UpdateUserResponse = z.infer<typeof UpdateUserResponseSchema>;
export type GetUserResponse = z.infer<typeof GetUserResponseSchema>;
export type ListUsersResponse = z.infer<typeof ListUsersResponseSchema>;
export type ListUserRightsResponse = z.infer<typeof ListUserRightsResponseSchema>;
export type GrantUserRightsRequest = z.infer<typeof GrantUserRightsRequestSchema>;
export type GrantUserRightsResponse = z.infer<typeof GrantUserRightsResponseSchema>;
export type RevokeUserRightsRequest = z.infer<typeof RevokeUserRightsRequestSchema>;
export type RevokeUserRightsResponse = z.infer<typeof RevokeUserRightsResponseSchema>;
export type UpdateUserIdentityProviderIdRequest = z.infer<typeof UpdateUserIdentityProviderIdRequestSchema>;
export type UpdateUserIdentityProviderIdResponse = z.infer<typeof UpdateUserIdentityProviderIdResponseSchema>;
export type DeleteUserResponse = z.infer<typeof DeleteUserResponseSchema>;
export type AllocatePartyRequest = z.infer<typeof AllocatePartyRequestSchema>;
export type AllocatePartyResponse = z.infer<typeof AllocatePartyResponseSchema>;
export type UpdatePartyDetailsRequest = z.infer<typeof UpdatePartyDetailsRequestSchema>;
export type UpdatePartyDetailsResponse = z.infer<typeof UpdatePartyDetailsResponseSchema>;
export type ListKnownPartiesResponse = z.infer<typeof ListKnownPartiesResponseSchema>;
export type GetPartiesResponse = z.infer<typeof GetPartiesResponseSchema>;
export type GetParticipantIdResponse = z.infer<typeof GetParticipantIdResponseSchema>;
