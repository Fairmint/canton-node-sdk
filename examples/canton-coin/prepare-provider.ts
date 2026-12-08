/**
 * Shared setup of the Canton Coin `prepare` examples: a wallet over a read-only CIP-0103 provider that answers the
 * wallet's ledger reads from a Ledger JSON API and refuses to submit, so `wallet.prepare` builds the exact submission
 * for a signer elsewhere (an external party's key, an organization's approvals) and nothing is sent.
 *
 * Environment:
 *
 * - `LEDGER_JSON_API_URL`: the Ledger JSON API that hosts the party (for example `http://localhost:3975` on LocalNet).
 * - `LEDGER_ACCESS_TOKEN`: a token that may read as the party (optional on an unauthenticated ledger).
 * - `PARTY_ID`: the wallet party.
 * - `CANTON_NETWORK`: `devnet` (default) or `mainnet`; picks SV-1's Scan as Canton Coin's registry.
 * - `SCAN_URL`: another Scan (LocalNet: `http://scan.localhost:4000/api/scan`); `DSO_PARTY` pins its DSO party.
 */
import {
  AMULET_REGISTRY_BASE_URLS,
  createWallet,
  type Cip103Provider,
  type Wallet,
  type WalletSubmission,
} from '../../src/wallets';

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') throw new Error(`Set ${name} (see the example's header)`);
  return value;
}

/** A provider that reads through the Ledger JSON API and never signs. */
function ledgerReadProvider(baseUrl: string, token: string | undefined): Cip103Provider {
  return {
    async request(args) {
      if (args.method !== 'ledgerApi') {
        throw Object.assign(new Error(`${args.method} is not available: this provider only reads`), { code: 4200 });
      }
      const { requestMethod, resource, body } = args.params as {
        requestMethod: 'get' | 'post';
        resource: string;
        body?: unknown;
      };
      const response = await fetch(`${baseUrl.replace(/\/+$/, '')}${resource}`, {
        method: requestMethod.toUpperCase(),
        headers: {
          'content-type': 'application/json',
          ...(token !== undefined && { authorization: `Bearer ${token}` }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      if (!response.ok)
        throw new Error(`${requestMethod.toUpperCase()} ${resource} answered ${response.status}: ${text}`);
      return JSON.parse(text) as unknown;
    },
    on: () => undefined,
    removeListener: () => undefined,
  };
}

/** The wallet of `PARTY_ID`, configured from the environment. */
export function walletFromEnv(): Wallet {
  const network = process.env['CANTON_NETWORK'] === 'mainnet' ? 'mainnet' : 'devnet';
  const scanUrl = process.env['SCAN_URL'];
  const dsoParty = process.env['DSO_PARTY'];
  return createWallet({
    provider: ledgerReadProvider(required('LEDGER_JSON_API_URL'), process.env['LEDGER_ACCESS_TOKEN']),
    partyId: required('PARTY_ID'),
    network,
    cantonCoin: {
      ...(scanUrl !== undefined && { registryUrl: scanUrl }),
      ...(dsoParty !== undefined && { dsoParty }),
    },
  });
}

/** The DSO party Canton Coin's instrument names: pinned, else the registry's `adminId`. */
export async function cantonCoinDso(): Promise<string> {
  const pinned = process.env['DSO_PARTY'];
  if (pinned !== undefined) return pinned;
  const network = process.env['CANTON_NETWORK'] === 'mainnet' ? 'mainnet' : 'devnet';
  const scanUrl = process.env['SCAN_URL'] ?? AMULET_REGISTRY_BASE_URLS[network];
  const response = await fetch(`${scanUrl.replace(/\/+$/, '')}/registry/metadata/v1/info`);
  const info = (await response.json()) as { adminId?: string };
  if (info.adminId === undefined) throw new Error(`${scanUrl} named no DSO party`);
  return info.adminId;
}

/** Print what a signer would be asked to sign. */
export function printSubmission(title: string, submission: WalletSubmission): void {
  console.log(`${title}\n`);
  console.log(JSON.stringify(submission, null, 2));
  console.log('\nNothing was submitted: sign and submit this as the party (prepare, then execute).');
}
