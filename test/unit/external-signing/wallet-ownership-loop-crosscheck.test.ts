/**
 * Checks a wallet ownership proof as Loop returns it (hex raw key, hex signature) with an independent verifier written
 * like apiv2's venue party proof: base64 raw key and signature, party namespace equal to the key's Canton fingerprint,
 * Ed25519 over the message's UTF-8 bytes. `Buffer.from(hex, 'hex').toString('base64')` is the whole conversion between
 * the two formats. The verifier is a copy: nothing here notices if apiv2 changes.
 *
 * The tests of a real Loop DevNet sample run only when `fixtures/loop-devnet-ownership-proof.json` exists (see the
 * `.example.json` next to it).
 */
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyWalletOwnership } from '../../../src/utils/external-signing';
import {
  parseWalletOwnershipMessage,
  proveWalletOwnership,
  type WalletOwnershipChallenge,
  type WalletOwnershipProof,
} from '../../../src/wallets/ownership';
import { accountProvider } from '../wallets/helpers';

/** The Canton fingerprint of a raw Ed25519 key: `1220` + SHA-256(int32 BE purpose 12 || raw key), written out here. */
function cantonFingerprint(rawKey: Buffer): string {
  const purpose = Buffer.alloc(4);
  purpose.writeInt32BE(12);
  return `1220${createHash('sha256').update(purpose).update(rawKey).digest('hex')}`;
}

/** The independent verifier described at the top of this file. */
function apiStyleCheck(input: {
  partyId: string;
  publicKeyBase64: string;
  message: string;
  signatureBase64: string;
}): boolean {
  const rawKey = Buffer.from(input.publicKeyBase64, 'base64');
  if (rawKey.length !== 32) return false;
  const separator = input.partyId.lastIndexOf('::');
  if (separator === -1 || input.partyId.slice(separator + 2) !== cantonFingerprint(rawKey)) return false;
  const key = createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: rawKey.toString('base64url') },
    format: 'jwk',
  });
  return verify(null, Buffer.from(input.message, 'utf8'), key, Buffer.from(input.signatureBase64, 'base64'));
}

/** Loop's hex key and signature, converted to the base64 apiv2 takes. */
function toApiStyle(proof: WalletOwnershipProof): {
  partyId: string;
  publicKeyBase64: string;
  message: string;
  signatureBase64: string;
} {
  return {
    partyId: proof.partyId,
    publicKeyBase64: Buffer.from(proof.publicKey, 'hex').toString('base64'),
    message: proof.message,
    signatureBase64: Buffer.from(proof.signature, 'hex').toString('base64'),
  };
}

const HEX_KEY = /^[0-9a-fA-F]{64}$/;
const HEX_SIGNATURE = /^[0-9a-fA-F]{128}$/;

describe('Loop wallet ownership proof cross-check (synthetic sample)', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const rawKey = Buffer.from(publicKey.export({ format: 'jwk' }).x ?? '', 'base64url');
  const namespace = cantonFingerprint(rawKey);
  const partyId = `loop-holder::${namespace}`;
  const challenge: WalletOwnershipChallenge = {
    domain: 'explorer.example.com',
    nonce: 'crosscheck-nonce-0123',
    issuedAt: '2026-11-19T12:00:00.000Z',
    expiresAt: '2026-11-19T12:05:00.000Z',
    network: 'canton:devnet',
  };

  /** A proof as Loop would return it: CIP-0103 signMessage over the canonical text, hex key and hex signature. */
  async function loopProof(): Promise<WalletOwnershipProof> {
    const provider = accountProvider({
      party: partyId,
      account: { publicKey: rawKey.toString('hex'), namespace },
      signMessage: (message) => ({ signature: sign(null, Buffer.from(message, 'utf8'), privateKey).toString('hex') }),
    });
    return proveWalletOwnership(
      { provider, partyId, network: 'devnet' },
      { challenge, now: () => new Date('2026-11-19T12:00:30.000Z') }
    );
  }

  it('passes the apiv2-style check once the hex key and signature are converted to base64', async () => {
    expect(apiStyleCheck(toApiStyle(await loopProof()))).toBe(true);
  });
});

const REAL_SAMPLE_PATH = join(__dirname, 'fixtures', 'loop-devnet-ownership-proof.json');

if (existsSync(REAL_SAMPLE_PATH)) {
  describe('Loop wallet ownership proof cross-check (real Loop DevNet sample)', () => {
    const sample = JSON.parse(readFileSync(REAL_SAMPLE_PATH, 'utf8')) as WalletOwnershipProof;
    const fields = parseWalletOwnershipMessage(sample.message);

    it('is a canonical ownership message with a hex raw key and a hex signature, as Loop is expected to return', () => {
      expect(fields).not.toBeNull();
      expect(sample.publicKey).toMatch(HEX_KEY);
      expect(sample.signature).toMatch(HEX_SIGNATURE);
    });

    it("has a party namespace equal to the key's Canton fingerprint", () => {
      const namespace = sample.partyId.slice(sample.partyId.lastIndexOf('::') + 2);
      expect(namespace).toBe(cantonFingerprint(Buffer.from(sample.publicKey, 'hex')));
    });

    it('verifies with verifyWalletOwnership (checked at its issue time)', () => {
      if (fields === null) throw new Error('The sample message is not a canonical ownership message');
      expect(
        verifyWalletOwnership(sample, {
          expectedNonce: fields.nonce,
          expectedDomain: fields.domain,
          expectedPartyId: sample.partyId,
          now: new Date(fields.issuedAt),
        })
      ).toMatchObject({ verified: true, partyId: sample.partyId });
    });

    it('passes the apiv2-style check after hex to base64 conversion', () => {
      expect(apiStyleCheck(toApiStyle(sample))).toBe(true);
    });
  });
}
