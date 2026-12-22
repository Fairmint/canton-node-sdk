import { randomUUID } from 'node:crypto';
import { type LedgerJsonApiClient } from '../../clients/ledger-json-api';
import { ValidationError } from '../../core/errors';
import { normalizeCantonEd25519Signature } from './canton-ed25519-signer';
import { assertCantonHashSigned } from './hash-signature';
import { assertPartyKey } from './party-identity';
import {
  executeExternalTransactionAndWait,
  type ExecuteExternalTransactionAndWaitResult,
  type InteractiveSubmissionHashingSchemeVersion,
} from './execute-external-transaction';
import { CANTON_ED25519_SIGNATURE_ALGORITHM, CANTON_RAW_SIGNATURE_FORMAT } from './external-party-onboarding';
import { assertSubmittedPreparedTransaction } from './prepared-transaction';

export interface ExecuteExternalPartySignedTransactionOptions {
  readonly ledgerClient: LedgerJsonApiClient;
  /** Ledger user that prepared the transaction (it needs `actAs` on `partyId`). */
  readonly userId: string;
  /** The external party whose key signed the prepared transaction hash. */
  readonly partyId: string;
  /** The party's raw (32-byte) or DER-wrapped Ed25519 public key, base64. */
  readonly publicKeyBase64: string;
  /** When given, must match the fingerprint derived from `publicKeyBase64`. */
  readonly publicKeyFingerprint?: string | null;
  /** The participant's prepared transaction, base64, as prepare returned it. */
  readonly preparedTransaction: string;
  /** The signed hash (32 bytes, hex); it must be the hash of `preparedTransaction` under `hashingSchemeVersion`. */
  readonly preparedTransactionHashHex: string;
  /** Ed25519 signature over the hash bytes, base64; unpadded, base64url and whitespace-padded input is accepted. */
  readonly signatureBase64: string;
  /** The scheme the transaction was prepared under, and is executed under. Default: V2. */
  readonly hashingSchemeVersion?: InteractiveSubmissionHashingSchemeVersion;
  readonly submissionId?: string;
}

/**
 * Verifies one external party's Ed25519 signature over a prepared transaction hash, executes the transaction with it
 * (`interactiveSubmissionExecuteAndWait`), and returns the update id.
 *
 * Checked before anything is sent: the party id belongs to the public key; the hash is the hash of
 * `preparedTransaction`, recomputed here; the transaction acts only as `partyId`; and the signature verifies against
 * the hash. The command id and synchronizer are whatever the transaction states.
 */
export async function executeExternalPartySignedTransaction(
  options: ExecuteExternalPartySignedTransactionOptions
): Promise<ExecuteExternalTransactionAndWaitResult> {
  if (!options.userId.trim()) {
    throw new ValidationError('userId is required', { userId: options.userId });
  }
  const publicKeyFingerprint = assertPartyKey({
    partyId: options.partyId,
    publicKeyBase64: options.publicKeyBase64,
    ...(options.publicKeyFingerprint !== undefined ? { publicKeyFingerprint: options.publicKeyFingerprint } : {}),
  });
  const hashingSchemeVersion = options.hashingSchemeVersion ?? 'HASHING_SCHEME_VERSION_V2';
  await assertSubmittedPreparedTransaction({
    preparedTransaction: options.preparedTransaction,
    preparedTransactionHashHex: options.preparedTransactionHashHex,
    hashingScheme: hashingSchemeVersion,
    expected: { actAs: [options.partyId] },
  });
  await assertCantonHashSigned({
    publicKeyBase64: options.publicKeyBase64,
    hashHex: options.preparedTransactionHashHex,
    signatureBase64: options.signatureBase64,
  });
  // The execute request accepts only canonical padded base64, while verification also accepts other spellings.
  const signature = normalizeCantonEd25519Signature({ signatureBase64: options.signatureBase64 });

  return executeExternalTransactionAndWait({
    ledgerClient: options.ledgerClient,
    userId: options.userId,
    preparedTransaction: options.preparedTransaction,
    hashingSchemeVersion,
    submissionId: options.submissionId ?? randomUUID(),
    partySignatures: [
      {
        party: options.partyId,
        signatures: [
          {
            signature,
            signedBy: publicKeyFingerprint,
            format: CANTON_RAW_SIGNATURE_FORMAT,
            signingAlgorithmSpec: CANTON_ED25519_SIGNATURE_ALGORITHM,
          },
        ],
      },
    ],
  });
}
