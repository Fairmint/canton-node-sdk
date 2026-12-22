/**
 * The SDK's `publicKeyBase64` inputs, as canton-protocol reads them. Internal: not exported from the package.
 *
 * Canton-protocol also reads a string of 64 or 88 hex characters (optionally `0x`-prefixed) as a hex key. The SDK's key
 * inputs are base64, so such a string is refused rather than read another way. Browser-safe: it loads only
 * `@fairmint/canton-protocol/party`.
 */
import { CantonProtocolError } from '@fairmint/canton-protocol/party';

/** Canton-protocol's hex key forms: 32 or 44 bytes as hex, optionally `0x`-prefixed. */
const HEX_KEY_PATTERN = /^(?:0x)?(?:[0-9a-fA-F]{64}|[0-9a-fA-F]{88})$/;

/** `publicKeyBase64` unchanged; a hex key string throws `CantonProtocolError` `INVALID_INPUT`. */
export function base64PublicKey(publicKeyBase64: string): string {
  if (typeof publicKeyBase64 === 'string' && HEX_KEY_PATTERN.test(publicKeyBase64.trim())) {
    throw new CantonProtocolError(
      'INVALID_INPUT',
      'publicKeyBase64 must be a base64 Ed25519 public key (raw 32 bytes or DER 44 bytes), not hex',
      { field: 'publicKeyBase64' }
    );
  }
  return publicKeyBase64;
}
