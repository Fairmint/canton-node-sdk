/**
 * Wrappers over `@fairmint/canton-protocol/party` for caller input: what canton-protocol refuses (`INVALID_INPUT`)
 * becomes a {@link ValidationError} with the refusal as `cause`. Internal: not exported from the package.
 */
import {
  buildExternalPartyId,
  decodeEd25519PublicKey,
  fingerprintEd25519PublicKey,
  isCantonHash,
  isCantonProtocolError,
  encodeCantonPublicKey,
  parsePartyId,
} from '@fairmint/canton-protocol/party';
import { ValidationError } from '../../core/errors';
import { base64PublicKey } from '../../external-parties/key-input';

/** A party ID, the Ed25519 public key that should control it, and optionally the key's fingerprint as the caller has it. */
export interface PartyKeyInput {
  readonly partyId: string;
  readonly publicKeyBase64: string;
  readonly publicKeyFingerprint?: string | null;
}

export function onCallerInput<T>(call: () => T): T {
  try {
    return call();
  } catch (error) {
    throw callerInputError(error);
  }
}

/** Turns canton-protocol's `INVALID_INPUT` refusal into a {@link ValidationError}; returns anything else as it is. */
export function callerInputError(error: unknown): unknown {
  if (isCantonProtocolError(error, 'INVALID_INPUT')) {
    const validation = new ValidationError(error.message, error.field === undefined ? {} : { field: error.field });
    Object.defineProperty(validation, 'cause', { value: error, enumerable: false, writable: true });
    return validation;
  }
  return error;
}

/** Canton's encoding (DER X.509 SubjectPublicKeyInfo, base64) of a raw or DER Ed25519 public key, given as base64. */
export function cantonPublicKeyBase64(publicKeyBase64: string): string {
  return onCallerInput(() => encodeCantonPublicKey(base64PublicKey(publicKeyBase64)));
}

/** The raw 32 bytes of a raw or DER Ed25519 public key, given as base64. */
export function rawEd25519PublicKey(publicKeyBase64: string): Uint8Array {
  return onCallerInput(() => decodeEd25519PublicKey(base64PublicKey(publicKeyBase64)));
}

/** The Canton fingerprint of a raw or DER Ed25519 public key, given as base64. */
export function publicKeyFingerprintOf(publicKeyBase64: string): string {
  return onCallerInput(() => fingerprintEd25519PublicKey(base64PublicKey(publicKeyBase64)));
}

/**
 * The external party ID `hint::fingerprint`, with `partyHint` trimmed first. Onboarding refuses a hint with surrounding
 * whitespace instead ({@link requestedExternalPartyId}).
 */
export function externalPartyIdOf(partyHint: string, publicKeyFingerprint: string): string {
  const hint = typeof partyHint === 'string' ? partyHint.trim() : partyHint;
  return onCallerInput(() => buildExternalPartyId(hint, publicKeyFingerprint));
}

/**
 * The party ID Canton allocates for `partyHint` on `publicKeyBase64` (`hint::fingerprint`), to compare a participant's
 * answer with. Canton uses the hint exactly as sent, so one with leading or trailing whitespace is refused, not
 * trimmed.
 */
export function requestedExternalPartyId(partyHint: string, publicKeyBase64: string): string {
  if (typeof partyHint === 'string' && partyHint !== partyHint.trim()) {
    throw new ValidationError('partyHint must not start or end with whitespace', { partyHint });
  }
  return externalPartyIdOf(partyHint, publicKeyFingerprintOf(publicKeyBase64));
}

/**
 * Whether `partyId` has whitespace around it. A party ID is never trimmed: a space is a valid Daml-LF Party character,
 * so ` alice::…` would otherwise parse with ` alice` as its hint.
 */
export function hasSurroundingWhitespace(partyId: string): boolean {
  return partyId !== partyId.trim();
}

/**
 * Checks that `partyId`'s namespace is the fingerprint of `publicKeyBase64`, and that a caller-supplied fingerprint, if
 * any, matches; returns the fingerprint. An ID with whitespace around it is refused, never trimmed.
 */
export function assertPartyKey(input: PartyKeyInput): string {
  if (typeof input.partyId === 'string' && hasSurroundingWhitespace(input.partyId)) {
    throw new ValidationError('Canton party ID must not have whitespace around it', {
      partyId: input.partyId,
    });
  }
  const parsed = parsePartyId(input.partyId);
  if (parsed === null) {
    throw new ValidationError('Expected a Canton party ID with one public key fingerprint suffix', {
      partyId: input.partyId,
    });
  }
  const keyFingerprint = publicKeyFingerprintOf(input.publicKeyBase64);
  const suppliedFingerprint = input.publicKeyFingerprint?.trim();
  if (suppliedFingerprint && suppliedFingerprint !== keyFingerprint) {
    throw new ValidationError('Submitted public key fingerprint does not match the public key', {
      suppliedFingerprint,
      keyFingerprint,
    });
  }
  if (parsed.namespace !== keyFingerprint) {
    throw new ValidationError('Canton party ID does not match the submitted public key', {
      partyFingerprint: parsed.namespace,
      keyFingerprint,
    });
  }
  return keyFingerprint;
}

/** A Canton hash (`1220` and 64 hex characters, either case) the caller passed as hex, in canonical lowercase form. */
export function cantonHashHexOf(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (!isCantonHash(normalized)) {
    throw new ValidationError('Expected a Canton SHA-256 multihash hex string', { value });
  }
  return normalized;
}
