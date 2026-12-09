#!/usr/bin/env tsx
/**
 * Example: prepare a Canton Coin transfer (CIP-56, through Scan's `ExternalPartyAmuletRules`)
 *
 * Builds the exact `TransferFactory_Transfer` an external party (or an organization's approvers) signs, from the
 * party's unlocked Canton Coin, without submitting it. Scan answers how the transfer runs: `direct` when the receiver
 * has a Canton Coin preapproval, `self`, else an `offer` the receiver accepts. Submit before its `executeBefore` (a day
 * by default) and while its disclosed context contracts are active: about `CANTON_COIN_SUBMIT_WINDOW_MS`, not
 * guaranteed. Prepare again if a disclosed contract was archived.
 *
 * Usage: LEDGER_JSON_API_URL=... PARTY_ID=... npx tsx examples/canton-coin-transfer.ts <receiver> <amount> [memo]
 * (environment: examples/canton-coin/prepare-provider.ts)
 */
import { cantonCoinDso, printSubmission, walletFromEnv } from './canton-coin/prepare-provider';

async function main(): Promise<void> {
  const [receiver, amount, memo] = process.argv.slice(2);
  if (receiver === undefined || amount === undefined) {
    console.log('Usage: npx tsx examples/canton-coin-transfer.ts <receiver-party> <amount> [memo]');
    process.exit(1);
  }
  const wallet = walletFromEnv();
  const instrumentId = { admin: await cantonCoinDso(), id: 'Amulet' };
  const plan = await wallet.planTransfer({ receiver, instrumentId, amount, ...(memo !== undefined && { memo }) });
  console.log(`${plan.kind}: ${plan.description}\n`);
  printSubmission(`Canton Coin transfer of ${amount} to ${receiver}`, await plan.prepare());
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
