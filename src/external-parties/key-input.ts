/**
 * The SDK's `publicKeyBase64` inputs, as canton-protocol reads them. Internal: not exported from the package.
 *
 * Since 0.2.0, canton-protocol also reads a key string of 64 or 88 hex characters (optionally `0x`-prefixed) as hex.
 * The SDK's key inputs are base64 (raw 32 bytes or DER 44 bytes), and every such string, read as base64, is 48 or 66
 * bytes or not base64 at all, so canton-protocol 0.1 refused it. This keeps that refusal, so a key the SDK takes as
 * base64 is never read another way. Browser-safe: it loads only `@fairmint/canton-protocol/party`.
 */
import { CantonProtocolError } from '@fairmint/canton-protocol/party';

/** Canton-protocol's hex key forms: 32 or 44 bytes as hex, optionally `0x`-prefixed. */
const HEX_KEY_PATTERN = /^(?:0x)?(?:[0-9a-fA-F]{64}|[0-9a-fA-F]{88})$/;

/**
 * `publicKeyBase64` as it is, for canton-protocol to read as base64; a string canton-protocol would read as hex is
 * refused with its `CantonProtocolError` `INVALID_INPUT` (`field` `publicKeyBase64`).
 */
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
