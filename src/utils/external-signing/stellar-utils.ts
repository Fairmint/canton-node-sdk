import { Keypair } from '@stellar/stellar-base';
import { ValidationError } from '../../core/errors';

/** Wraps a raw 32-byte Ed25519 public key in DER X.509 SubjectPublicKeyInfo format. */
export function wrapEd25519PublicKeyInDER(rawPublicKey: Buffer): Buffer {
  if (rawPublicKey.length !== 32) {
    throw new ValidationError(`Invalid Ed25519 public key length: ${rawPublicKey.length}, expected 32 bytes`, {
      actualLength: rawPublicKey.length,
      expectedLength: 32,
    });
  }

  // DER prefix for Ed25519 public keys in X.509 SubjectPublicKeyInfo format
  // 30 2a: SEQUENCE, length 42 (0x2a)
  // 30 05: SEQUENCE, length 5
  // 06 03: OBJECT IDENTIFIER, length 3
  // 2b 65 70: OID 1.3.101.112 (id-Ed25519)
  // 03 21: BIT STRING, length 33 (0x21)
  // 00: no unused bits
  const derPrefix = Buffer.from('302a300506032b6570032100', 'hex');

  return Buffer.concat([derPrefix, rawPublicKey]);
}

/** The keypair's public key as Canton takes it for external signing: base64 of the DER X.509 SubjectPublicKeyInfo. */
export function stellarPublicKeyToBase64(keypair: Keypair): string {
  const rawPublicKey = keypair.rawPublicKey();
  const derWrapped = wrapEd25519PublicKeyInDER(rawPublicKey);
  return derWrapped.toString('base64');
}

/**
 * Signs data with a Stellar keypair.
 *
 * @param data - A Buffer, or a base64 string of the bytes to sign
 * @returns Base64-encoded signature
 */
export function signWithStellarKeypair(keypair: Keypair, data: Buffer | string): string {
  const dataBuffer = typeof data === 'string' ? Buffer.from(data, 'base64') : data;
  const signature = keypair.sign(dataBuffer);
  return signature.toString('base64');
}

/** Loads a Stellar keypair from a secret key (starts with 'S'). */
export function loadStellarKeypair(secret: string): Keypair {
  return Keypair.fromSecret(secret);
}

export function generateStellarKeypair(): Keypair {
  return Keypair.random();
}

/** The keypair's raw public key as hex, for the Validator API. */
export function stellarPublicKeyToHex(keypair: Keypair): string {
  return keypair.rawPublicKey().toString('hex');
}

/** Signs a hex-encoded hash with a Stellar keypair and returns the signature as hex, for the Validator API. */
export function signHexWithStellarKeypair(keypair: Keypair, hexHash: string): string {
  const dataBuffer = Buffer.from(hexHash, 'hex');
  const signature = keypair.sign(dataBuffer);
  return signature.toString('hex');
}
