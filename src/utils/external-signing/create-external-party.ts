import type { Keypair } from '@stellar/stellar-base';
import type { LedgerJsonApiClient } from '../../clients/ledger-json-api';
import { OperationError, OperationErrorCode } from '../../core/errors';
import { normalizeAllocationUserId } from './allocation-user-id';
import {
  checkOnboardingHosting,
  resolveOnboardingHosting,
  verifyGeneratedOnboardingTopology,
} from './onboarding-topology';
import { assertPartyKey, requestedExternalPartyId } from './party-identity';
import { stellarPublicKeyToBase64, stellarPublicKeyToHex } from './stellar-utils';

export interface CreateExternalPartyParams {
  readonly ledgerClient: LedgerJsonApiClient;
  /** Stellar keypair for the party (Ed25519). */
  readonly keypair: Keypair;
  /** The party ID is `partyName::fingerprint`. Used exactly as given: leading or trailing whitespace is refused. */
  readonly partyName: string;
  /** Synchronizer ID to onboard the party on. */
  readonly synchronizerId: string;
  /** Identity provider ID (default: 'default'). */
  readonly identityProviderId?: string;
  /**
   * Participant user granted `CanActAs` on the new party. Trimmed, then checked with Canton's user id rule (at most 128
   * characters, ASCII letters, digits and "@^$.!`-#+'~_|:()"). Omit to grant no user rights.
   */
  readonly userId?: string;
  /** If true, the local participant will only observe, not confirm (default: false). */
  readonly localParticipantObservationOnly?: boolean;
  /**
   * Other participant UIDs that should confirm for this party: `name::1220<64 lowercase hex>` without the `PAR::`
   * prefix, each listed once, and not the local participant.
   */
  readonly otherConfirmingParticipantUids?: readonly string[];
  /**
   * Confirmation threshold for multi-hosted party: a non-negative integer, at most the number of confirming
   * participants (default, or 0: all confirmers).
   */
  readonly confirmationThreshold?: number;
  /** Other participant UIDs that should only observe (same form and rules as `otherConfirmingParticipantUids`). */
  readonly observingParticipantUids?: readonly string[];
  /**
   * The local participant's unique identifier (same form as `otherConfirmingParticipantUids`) as the caller knows it.
   * When set, a participant that reports any other identifier is refused before anything is signed. Without it, which
   * participant hosts the party with the local permission is the participant's own word.
   */
  readonly expectedLocalParticipantUid?: string;
}

export interface CreateExternalPartyResult {
  /** Generated party ID (e.g., "alice::12abc..."). */
  readonly partyId: string;
  /** Hex-encoded raw Ed25519 public key. */
  readonly publicKey: string;
  readonly publicKeyFingerprint: string;
  /** Stellar address (public key in Stellar format). */
  readonly stellarAddress: string;
  /** Stellar secret key (KEEP SECURE!). */
  readonly stellarSecret: string;
}

/**
 * Creates an external party in Canton 3.4 or later: generates its topology transactions, checks them, signs their
 * multi-hash with the keypair, and allocates the party.
 *
 * The participant's answer is not signed on its word: the generated topology must state exactly the requested
 * onboarding (party `partyName::fingerprint`, key and its usages, hosting participants with their permissions,
 * confirmation threshold), and the signed multi-hash is recomputed from it. Otherwise it throws an `OperationError`
 * (`TRANSACTION_FAILED`) and nothing is signed or allocated.
 *
 * @example
 *   ```typescript
 *   import { Keypair } from '@stellar/stellar-base';
 *   import { createExternalParty } from '@fairmint/canton-node-sdk';
 *
 *   const keypair = Keypair.random();
 *   const party = await createExternalParty({
 *     ledgerClient,
 *     keypair,
 *     partyName: 'alice',
 *     synchronizerId: 'global-synchronizer',
 *   });
 *
 *   console.log('Party ID:', party.partyId);
 *   console.log('Public Key Fingerprint:', party.publicKeyFingerprint);
 *   ```;
 */
export async function createExternalParty(params: CreateExternalPartyParams): Promise<CreateExternalPartyResult> {
  const {
    ledgerClient,
    keypair,
    partyName,
    synchronizerId,
    identityProviderId = 'default',
    userId: rawUserId,
    localParticipantObservationOnly,
    otherConfirmingParticipantUids,
    confirmationThreshold,
    observingParticipantUids,
    expectedLocalParticipantUid,
  } = params;
  const userId = rawUserId === undefined ? undefined : normalizeAllocationUserId(rawUserId);
  const hostingRequest = checkOnboardingHosting({
    localParticipantObservationOnly,
    otherConfirmingParticipantUids,
    confirmationThreshold,
    observingParticipantUids,
    expectedLocalParticipantUid,
  });

  const publicKeyBase64 = stellarPublicKeyToBase64(keypair);
  const publicKeyHex = stellarPublicKeyToHex(keypair);
  const expectedPartyId = requestedExternalPartyId(partyName, publicKeyBase64);

  const hosting = await resolveOnboardingHosting(ledgerClient, hostingRequest);
  const topology = await ledgerClient.generateExternalPartyTopology({
    synchronizer: synchronizerId,
    partyHint: partyName,
    publicKey: {
      format: 'CRYPTO_KEY_FORMAT_DER_X509_SUBJECT_PUBLIC_KEY_INFO',
      keyData: publicKeyBase64,
      keySpec: 'SIGNING_KEY_SPEC_EC_CURVE25519',
    },
    localParticipantObservationOnly,
    otherConfirmingParticipantUids: otherConfirmingParticipantUids ? [...otherConfirmingParticipantUids] : undefined,
    confirmationThreshold,
    observingParticipantUids: observingParticipantUids ? [...observingParticipantUids] : undefined,
  });

  const { partyId, multiHash, topologyTransactions } = topology;

  if (!partyId) {
    throw new OperationError(
      'No party ID returned from topology generation',
      OperationErrorCode.PARTY_CREATION_FAILED,
      { partyName, synchronizerId }
    );
  }

  if (!multiHash) {
    throw new OperationError(
      'No multi-hash returned from topology generation',
      OperationErrorCode.PARTY_CREATION_FAILED,
      { partyName, synchronizerId, partyId }
    );
  }

  const rawTopologyTransactions: unknown = topologyTransactions;
  if (
    !Array.isArray(rawTopologyTransactions) ||
    rawTopologyTransactions.length === 0 ||
    !rawTopologyTransactions.every((transaction) => typeof transaction === 'string')
  ) {
    throw new OperationError(
      'No topology transactions returned from topology generation',
      OperationErrorCode.PARTY_CREATION_FAILED,
      { partyName, synchronizerId, partyId }
    );
  }

  // The party must be this key's, and the topology exactly the requested onboarding.
  let publicKeyFingerprint: string;
  try {
    publicKeyFingerprint = assertPartyKey({ partyId, publicKeyBase64 });
  } catch (error) {
    throw new OperationError(
      'Topology generation returned a party ID that does not match the keypair',
      OperationErrorCode.PARTY_CREATION_FAILED,
      { partyId, partyName, cause: error instanceof Error ? error.message : String(error) }
    );
  }
  if (partyId !== expectedPartyId) {
    throw new OperationError(
      'Topology generation returned a party ID that is not the requested party',
      OperationErrorCode.PARTY_CREATION_FAILED,
      { expectedPartyId, partyId, partyName }
    );
  }
  const multiHashHex = verifyGeneratedOnboardingTopology({
    transactions: rawTopologyTransactions,
    multiHash,
    partyId: expectedPartyId,
    publicKeyBase64,
    hosting,
  });

  // Canton takes the raw signature as base64.
  const multiHashSignature = keypair.sign(Buffer.from(multiHashHex, 'hex')).toString('base64');

  const onboardingTransactions = rawTopologyTransactions.map((transaction) => ({ transaction }));

  const allocateResult = await ledgerClient.allocateExternalParty({
    synchronizer: synchronizerId,
    identityProviderId,
    ...(userId !== undefined ? { userId } : {}),
    onboardingTransactions,
    multiHashSignatures: [
      {
        format: 'SIGNATURE_FORMAT_RAW',
        signature: multiHashSignature,
        signedBy: publicKeyFingerprint,
        signingAlgorithmSpec: 'SIGNING_ALGORITHM_SPEC_ED25519',
      },
    ],
  });

  if (!allocateResult.partyId) {
    throw new OperationError(
      'Failed to allocate external party - no party ID returned',
      OperationErrorCode.PARTY_CREATION_FAILED,
      { partyName, synchronizerId }
    );
  }

  return {
    partyId: allocateResult.partyId,
    publicKey: publicKeyHex,
    publicKeyFingerprint,
    stellarAddress: keypair.publicKey(),
    stellarSecret: keypair.secret(),
  };
}
