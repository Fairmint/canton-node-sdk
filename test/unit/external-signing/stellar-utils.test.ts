import { Keypair } from '@stellar/stellar-base';
import {
  generateStellarKeypair,
  loadStellarKeypair,
  signHexWithStellarKeypair,
  signWithStellarKeypair,
  stellarPublicKeyToBase64,
  stellarPublicKeyToHex,
  wrapEd25519PublicKeyInDER,
} from '../../../src/utils/external-signing/stellar-utils';

/** The DER SubjectPublicKeyInfo header of an Ed25519 key (OID 1.3.101.112). */
const ED25519_SPKI_PREFIX_HEX = '302a300506032b6570032100';

describe('stellar-utils', () => {
  let keypair: Keypair;

  beforeEach(() => {
    // A throwaway secret from Keypair.random().
    keypair = Keypair.fromSecret('SBGWSG6BTNCKCOB3DIFBGCVMUPQFYPA2G4O34RMTB343OYPXU5DJDVMN');
  });

  describe('wrapEd25519PublicKeyInDER', () => {
    it('wraps a 32-byte Ed25519 public key in DER format', () => {
      const rawPublicKey = keypair.rawPublicKey();
      const wrapped = wrapEd25519PublicKeyInDER(rawPublicKey);

      expect(wrapped.toString('hex')).toBe(`${ED25519_SPKI_PREFIX_HEX}${rawPublicKey.toString('hex')}`);
    });

    it.each([0, 16])('refuses a %i-byte key', (length) => {
      expect(() => wrapEd25519PublicKeyInDER(Buffer.alloc(length))).toThrow(
        `Invalid Ed25519 public key length: ${length}, expected 32 bytes`
      );
    });
  });

  describe('stellarPublicKeyToBase64', () => {
    it('returns the DER-wrapped public key as base64', () => {
      expect(Buffer.from(stellarPublicKeyToBase64(keypair), 'base64').toString('hex')).toBe(
        `${ED25519_SPKI_PREFIX_HEX}${keypair.rawPublicKey().toString('hex')}`
      );
    });
  });

  describe('stellarPublicKeyToHex', () => {
    it('matches raw public key bytes', () => {
      const result = stellarPublicKeyToHex(keypair);
      const rawKey = keypair.rawPublicKey();
      expect(result).toBe(rawKey.toString('hex'));
    });
  });

  describe('signWithStellarKeypair', () => {
    it('signs the bytes of a Buffer or a base64 string', () => {
      const data = Buffer.from('test message');
      for (const input of [data, data.toString('base64')]) {
        const signature = Buffer.from(signWithStellarKeypair(keypair, input), 'base64');
        expect(keypair.verify(data, signature)).toBe(true);
      }
    });
  });

  describe('signHexWithStellarKeypair', () => {
    it('produces verifiable hex signature', () => {
      const hexHash = 'deadbeef0123456789abcdef';
      const signature = signHexWithStellarKeypair(keypair, hexHash);
      const sigBuffer = Buffer.from(signature, 'hex');
      const dataBuffer = Buffer.from(hexHash, 'hex');

      expect(keypair.verify(dataBuffer, sigBuffer)).toBe(true);
    });
  });

  describe('loadStellarKeypair', () => {
    it('loads keypair from valid secret', () => {
      const secret = 'SBGWSG6BTNCKCOB3DIFBGCVMUPQFYPA2G4O34RMTB343OYPXU5DJDVMN';
      const loaded = loadStellarKeypair(secret);

      expect(loaded.publicKey()).toBe(keypair.publicKey());
      expect(loaded.secret()).toBe(secret);
    });
  });

  describe('generateStellarKeypair', () => {
    it('generates unique keypairs', () => {
      const kp1 = generateStellarKeypair();
      const kp2 = generateStellarKeypair();

      expect(kp1.publicKey()).not.toBe(kp2.publicKey());
      expect(kp1.secret()).not.toBe(kp2.secret());
    });
  });
});
