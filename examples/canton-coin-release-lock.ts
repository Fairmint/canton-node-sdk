#!/usr/bin/env tsx
/**
 * Example: prepare the release of an expired Canton Coin lock
 *
 * A Canton Coin lock (a `LockedAmulet`) whose expiry passed and that no active transfer offer names can be released by
 * its owner alone (`LockedAmulet_OwnerExpireLockV2`), which turns it back into spendable Canton Coin. Without an
 * argument this lists the party's releasable locks (`WalletState` balances' `lockedInExpiredLocks`); with a locked
 * holding's contract id it prepares the release. A lock an active offer names is unlocked by withdrawing that offer.
 *
 * Usage: LEDGER_JSON_API_URL=... PARTY_ID=... npx tsx examples/canton-coin-release-lock.ts [locked-holding-cid]
 * (environment: examples/canton-coin/prepare-provider.ts)
 */
import { expiredUnclaimedLocks } from '../src/wallets';
import { printSubmission, walletFromEnv } from './canton-coin/prepare-provider';

async function main(): Promise<void> {
  const [lockedHoldingCid] = process.argv.slice(2);
  const wallet = walletFromEnv();
  if (lockedHoldingCid === undefined) {
    const state = await wallet.loadState();
    const offers = [...state.transferOffers.incoming, ...state.transferOffers.outgoing];
    const locks = expiredUnclaimedLocks(state.holdings, offers, Date.now());
    if (locks.length === 0) console.log('No expired Canton Coin lock to release.');
    for (const lock of locks) console.log(`${lock.contractId}  ${lock.amount} CC, expired ${lock.lockExpiresAt ?? ''}`);
    return;
  }
  printSubmission(
    `Release of the expired lock ${lockedHoldingCid}`,
    await wallet.prepare({ type: 'releaseExpiredLock', lockedHoldingCid })
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
