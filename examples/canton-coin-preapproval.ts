#!/usr/bin/env tsx
/**
 * Example: prepare a Canton Coin transfer preapproval request
 *
 * Canton Coin's preapproval is a Splice `TransferPreapproval` signed by the receiver, its provider and the DSO. The
 * receiver asks for it with a `TransferPreapprovalProposal`; the provider accepts it and pays the fee. A validator
 * accepts such a request automatically when its operator is the provider and its participant hosts the party, so the
 * provider is usually the hosting validator's operator party (`GET /api/validator/v0/validator-user`). Refused with
 * `already-exists` while the party has a live preapproval or an open request.
 *
 * Usage: LEDGER_JSON_API_URL=... PARTY_ID=... npx tsx examples/canton-coin-preapproval.ts <provider-party>
 * (environment: examples/canton-coin/prepare-provider.ts)
 */
import { cantonCoinDso, printSubmission, walletFromEnv } from './canton-coin/prepare-provider';

async function main(): Promise<void> {
  const [provider] = process.argv.slice(2);
  if (provider === undefined) {
    console.log('Usage: npx tsx examples/canton-coin-preapproval.ts <provider-party>');
    process.exit(1);
  }
  const wallet = walletFromEnv();
  const submission = await wallet.prepare({
    type: 'createTransferPreapproval',
    instrumentAdmin: await cantonCoinDso(),
    provider,
  });
  printSubmission(`Canton Coin preapproval request to ${provider}`, submission);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
