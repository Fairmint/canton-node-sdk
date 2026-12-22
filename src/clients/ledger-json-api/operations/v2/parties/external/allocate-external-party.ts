import { z } from 'zod';
import { type BaseClient, createApiOperation } from '../../../../../../core';
import type { paths } from '../../../../openapi';

type GeneratedRequest = paths['/v2/parties/external/allocate']['post']['requestBody']['content']['application/json'];
type GeneratedResponse =
  paths['/v2/parties/external/allocate']['post']['responses']['200']['content']['application/json'];

const SignatureSchema = z.object({
  format: z.string(),
  signature: z.string(),
  signedBy: z.string(),
  signingAlgorithmSpec: z.string(),
});

// Signatures must be present or omitted, not undefined.
const SignedTransactionSchema = z.union([
  z.object({
    transaction: z.string(),
    signatures: z.array(SignatureSchema),
  }),
  z.object({
    transaction: z.string(),
  }),
]);

/** Longest participant user id Canton accepts (Ledger API `User.id`). */
const MAX_USER_ID_LENGTH = 128;

/** Characters Canton allows in a participant user id: ASCII alphanumerics and the symbols "@^$.!`-#+'~_|:()". */
const USER_ID_CHARACTERS = /^[a-zA-Z0-9@^$.!`\-#+'~_|:()]*$/;

/**
 * Participant user id, checked with Canton's own `User.id` rule (non-empty, at most 128 characters, each an ASCII
 * alphanumeric or one of "@^$.!`-#+'~_|:()") after trimming, so the SDK refuses what the ledger would refuse.
 */
export const CantonUserIdSchema = z
  .string()
  .transform((value) => value.trim())
  .refine((value) => value.length > 0, { message: 'userId must not be empty' })
  .refine((value) => value.length <= MAX_USER_ID_LENGTH, {
    message: `userId must be at most ${MAX_USER_ID_LENGTH} characters`,
  })
  .refine((value) => USER_ID_CHARACTERS.test(value), {
    message: "userId may contain only ASCII letters, digits and the symbols @^$.!`-#+'~_|:()",
  });

export const AllocateExternalPartyParamsSchema = z.object({
  /** Synchronizer ID on which to onboard the party */
  synchronizer: z.string(),
  /** Topology transactions to onboard the external party (from generate-topology endpoint) */
  onboardingTransactions: z.array(SignedTransactionSchema),
  /** Signatures for the multi-hash (alternative to signatures on each individual transaction) */
  multiHashSignatures: z.array(SignatureSchema).optional(),
  /** Identity provider ID. If not set, assume the party is managed by the default identity provider. */
  identityProviderId: z.string(),
  /**
   * Participant user that gets `CanActAs` on the new party (sent as `userId`). Trimmed, then checked with Canton's user
   * id rule ({@link CantonUserIdSchema}). Omit it to grant no user rights (the ledger's default).
   */
  userId: CantonUserIdSchema.optional(),
});

export type AllocateExternalPartyParams = z.infer<typeof AllocateExternalPartyParamsSchema>;

export type AllocateExternalPartyResponse = GeneratedResponse;

/**
 * Allocate a new external party
 *
 * Completes the onboarding by submitting the topology transactions from the generate-topology endpoint, signed with the
 * external party's private key.
 *
 * @example
 *   ```typescript
 *   // Option 1: Using multi-hash signatures (recommended)
 *   const result = await client.allocateExternalParty({
 *     synchronizer: 'global-synchronizer',
 *     identityProviderId: 'default',
 *     onboardingTransactions: [{
 *       transaction: 'serialized-transaction'
 *     }],
 *     multiHashSignatures: [{
 *       format: 'SIGNATURE_FORMAT_RAW',
 *       signature: 'base64-encoded-signature',
 *       signedBy: 'public-key-fingerprint',
 *       signingAlgorithmSpec: 'SIGNING_KEY_SPEC_EC_CURVE25519'
 *     }]
 *   });
 *
 *   // Option 2: Using signed transactions
 *   const result = await client.allocateExternalParty({
 *     synchronizer: 'global-synchronizer',
 *     identityProviderId: 'default',
 *     onboardingTransactions: [{
 *       transaction: 'serialized-transaction',
 *       signatures: [{ ... }]
 *     }]
 *   });
 *   ```;
 */
export const AllocateExternalParty = createApiOperation<AllocateExternalPartyParams, AllocateExternalPartyResponse>({
  paramsSchema: AllocateExternalPartyParamsSchema,
  method: 'POST',
  buildUrl: (_params: AllocateExternalPartyParams, apiUrl: string) => `${apiUrl}/v2/parties/external/allocate`,
  buildRequestData: (params: AllocateExternalPartyParams, _client: BaseClient): GeneratedRequest => ({
    synchronizer: params.synchronizer,
    identityProviderId: params.identityProviderId,
    onboardingTransactions: params.onboardingTransactions,
    ...(params.multiHashSignatures && {
      multiHashSignatures: params.multiHashSignatures,
    }),
    ...(params.userId !== undefined ? { userId: params.userId } : {}),
  }),
});
