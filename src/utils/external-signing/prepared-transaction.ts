/**
 * Node-sdk's check of a prepared transaction before an external party's key signs its hash, and again before a signed
 * one is submitted. Internal: not exported from the package.
 *
 * The participant's word for the hash is never handed to a signer. `@fairmint/canton-protocol/transaction` recomputes
 * it from the transaction bytes under the hashing scheme node-sdk asked for, compares it with the participant's, and
 * checks that the transaction's metadata acts as the requested parties under the requested command id and
 * synchronizer.
 *
 * For a transaction the caller prepared elsewhere (`assertSubmittedPreparedTransaction`), the command id and
 * synchronizer are read from the transaction itself; the hash and acting parties are still checked exactly.
 */
import {
  type CantonProtocolError,
  decodePreparedTransactionMetadata,
  isCantonProtocolError,
  verifyPreparedTransaction,
} from '@fairmint/canton-protocol/transaction';
import { type InteractiveSubmissionHashingSchemeVersion } from '../../clients/ledger-json-api/schemas/api/interactive-submission';
import { OperationError, OperationErrorCode, ValidationError } from '../../core/errors';
import { callerInputError } from './party-identity';

/** V4 (external calls) needs a synchronizer on protocol version 36 or later; the participant refuses it on an older one. */
type HashingScheme = InteractiveSubmissionHashingSchemeVersion;

const HASHING_SCHEMES = [
  'HASHING_SCHEME_VERSION_V2',
  'HASHING_SCHEME_VERSION_V3',
  'HASHING_SCHEME_VERSION_V4',
] as const satisfies readonly HashingScheme[];

/** The type alone does not stop a JavaScript caller from passing another scheme. */
function assertHashingScheme(hashingScheme: unknown): asserts hashingScheme is HashingScheme {
  if (!(HASHING_SCHEMES as readonly unknown[]).includes(hashingScheme)) {
    throw new ValidationError(`hashingScheme must be one of ${HASHING_SCHEMES.join(', ')}`, {
      field: 'hashingScheme',
    });
  }
}

export interface PreparedTransactionExpectation {
  /** The parties it must act as: the exact set. */
  readonly actAs: readonly string[];
  /** The command id requested. Omitted: the one the transaction states (when another party chose it). */
  readonly commandId?: string | undefined;
  /** The synchronizer requested. Omitted: the one the transaction states (when another party chose it). */
  readonly synchronizerId?: string | undefined;
}

/** A participant's answer to a prepare request, with what node-sdk asked for. */
export interface ParticipantPreparedTransaction {
  /** Names the request in error messages, e.g. `interactive submission prepare`. */
  readonly operation: string;
  readonly preparedTransaction: unknown;
  /** The participant's hash of it: hex or base64, 32 bytes. */
  readonly preparedTransactionHash: unknown;
  /** The scheme node-sdk asked the transaction to be prepared under. */
  readonly hashingScheme: HashingScheme;
  /**
   * The scheme the answer names (every current prepare caller passes it): an answer naming another scheme than the one
   * requested is refused, so a participant cannot downgrade V3 to V2.
   */
  readonly answeredHashingScheme?: unknown;
  readonly expected: PreparedTransactionExpectation;
}

export interface VerifiedPreparedTransaction {
  readonly preparedTransaction: string;
  /** The recomputed hash, 64 lowercase hex characters: what the party signs. */
  readonly preparedTransactionHashHex: string;
  readonly hashingSchemeVersion: HashingScheme;
}

export interface SubmittedPreparedTransaction {
  readonly preparedTransaction: string;
  /** The hash the party signed: 32 bytes, hex. */
  readonly preparedTransactionHashHex: string;
  readonly hashingScheme: HashingScheme;
  readonly expected: PreparedTransactionExpectation;
}

const PREPARED_HASH_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;
/**
 * Stands in for a command id or synchronizer the transaction does not state (or that cannot be read): it never equals a
 * transaction's own value, so canton-protocol still recomputes the hash first and then refuses the metadata.
 */
const UNSTATED = '(not stated by the prepared transaction)';

/**
 * Verifies a participant's prepared transaction and resolves its recomputed hash. Nothing may be signed when it
 * rejects. A refusal of the participant's answer is an {@link OperationError} (`TRANSACTION_FAILED`) with
 * canton-protocol's refusal as `cause` and its `code` and `field` in the context. Bad caller input (an invalid
 * expectation, or a requested scheme other than V2, V3 or V4) is a {@link ValidationError}.
 */
export async function verifyParticipantPreparedTransaction(
  input: ParticipantPreparedTransaction
): Promise<VerifiedPreparedTransaction> {
  assertHashingScheme(input.hashingScheme);
  if ('answeredHashingScheme' in input && input.answeredHashingScheme !== input.hashingScheme) {
    throw new OperationError(
      `Canton ${input.operation} response is prepared under another hashing scheme than requested`,
      OperationErrorCode.TRANSACTION_FAILED,
      { requestedHashingScheme: input.hashingScheme, answeredHashingScheme: String(input.answeredHashingScheme) }
    );
  }
  if (typeof input.preparedTransaction !== 'string' || input.preparedTransaction.trim() === '') {
    throw new OperationError(
      `Canton ${input.operation} response did not include a prepared transaction`,
      OperationErrorCode.TRANSACTION_FAILED
    );
  }
  if (typeof input.preparedTransactionHash !== 'string') {
    throw new OperationError(
      `Canton ${input.operation} response did not include a valid prepared hash`,
      OperationErrorCode.TRANSACTION_FAILED
    );
  }
  const { preparedTransaction } = input;
  try {
    const verified = await verifyPreparedTransaction({
      preparedTransaction,
      hashingScheme: input.hashingScheme,
      hash: input.preparedTransactionHash,
      expected: expectedSubject(preparedTransaction, input.expected),
    });
    return {
      preparedTransaction,
      preparedTransactionHashHex: verified.hash,
      hashingSchemeVersion: input.hashingScheme,
    };
  } catch (error) {
    if (!isCantonProtocolError(error) || error.code === 'UNSUPPORTED') throw error;
    if (error.code === 'INVALID_INPUT' && error.field?.startsWith('expected') === true) {
      throw callerInputError(error);
    }
    throw withCause(
      new OperationError(participantRefusalMessage(input.operation, error), OperationErrorCode.TRANSACTION_FAILED, {
        ...refusalContext(error),
      }),
      error
    );
  }
}

/**
 * Checks, before a signed prepared transaction is submitted, that the signed hash is the transaction's under its scheme
 * and that the transaction states what is expected. Every refusal is a {@link ValidationError} with canton-protocol's
 * refusal, if any, as `cause`; nothing may be submitted when it rejects.
 */
export async function assertSubmittedPreparedTransaction(input: SubmittedPreparedTransaction): Promise<void> {
  assertHashingScheme(input.hashingScheme);
  if (
    typeof input.preparedTransactionHashHex !== 'string' ||
    !PREPARED_HASH_HEX_PATTERN.test(input.preparedTransactionHashHex.trim())
  ) {
    throw new ValidationError('preparedTransactionHashHex must be a 32-byte prepared-transaction hash, hex', {
      preparedTransactionHashHex: input.preparedTransactionHashHex,
    });
  }
  if (typeof input.preparedTransaction !== 'string' || input.preparedTransaction.trim() === '') {
    throw new ValidationError('preparedTransaction is required');
  }
  try {
    await verifyPreparedTransaction({
      preparedTransaction: input.preparedTransaction,
      hashingScheme: input.hashingScheme,
      hash: input.preparedTransactionHashHex,
      expected: expectedSubject(input.preparedTransaction, input.expected),
    });
  } catch (error) {
    if (!isCantonProtocolError(error) || error.code === 'UNSUPPORTED') throw error;
    if (error.code === 'INVALID_INPUT') throw callerInputError(error);
    throw withCause(new ValidationError(submittedRefusalMessage(error), refusalContext(error)), error);
  }
}

/** The expectation with any omitted command id or synchronizer read from the transaction itself. */
function expectedSubject(
  preparedTransaction: string,
  expected: PreparedTransactionExpectation
): { actAs: readonly string[]; commandId: string; synchronizerId: string } {
  if (expected.commandId !== undefined && expected.synchronizerId !== undefined) {
    return { actAs: expected.actAs, commandId: expected.commandId, synchronizerId: expected.synchronizerId };
  }
  const stated = readStatedMetadata(preparedTransaction);
  return {
    actAs: expected.actAs,
    commandId: expected.commandId ?? (stated.commandId || UNSTATED),
    synchronizerId: expected.synchronizerId ?? (stated.synchronizerId || UNSTATED),
  };
}

/**
 * The command id and synchronizer the transaction states, or empty strings when its bytes cannot be read (canton-
 * protocol then refuses the transaction itself: it hashes the same bytes, strictly, before comparing any metadata).
 */
function readStatedMetadata(preparedTransaction: string): { commandId: string; synchronizerId: string } {
  try {
    const { commandId, synchronizerId } = decodePreparedTransactionMetadata(preparedTransaction);
    return { commandId, synchronizerId };
  } catch {
    return { commandId: '', synchronizerId: '' };
  }
}

function participantRefusalMessage(operation: string, error: CantonProtocolError): string {
  if (error.code === 'HASH_MISMATCH') {
    return `Canton ${operation} response hash is not the hash of its prepared transaction`;
  }
  if (error.code === 'UNEXPECTED') {
    return `Canton ${operation} response prepared transaction does not state the requested ${error.field ?? 'details'}`;
  }
  if (error.code === 'UNDECODABLE') return `Canton ${operation} response prepared transaction cannot be hashed`;
  return error.field === 'hash'
    ? `Canton ${operation} response did not include a valid prepared hash`
    : `Canton ${operation} response did not include a valid prepared transaction`;
}

function submittedRefusalMessage(error: CantonProtocolError): string {
  if (error.code === 'HASH_MISMATCH') return 'preparedTransactionHashHex is not the hash of preparedTransaction';
  if (error.code === 'UNEXPECTED') return `preparedTransaction does not state the expected ${error.field ?? 'details'}`;
  return 'preparedTransaction cannot be decoded and hashed';
}

function refusalContext(error: CantonProtocolError): Record<string, string> {
  return { code: error.code, ...(error.field === undefined ? {} : { field: error.field }) };
}

function withCause<E extends Error>(wrapper: E, cause: unknown): E {
  Object.defineProperty(wrapper, 'cause', { value: cause, enumerable: false, writable: true });
  return wrapper;
}
