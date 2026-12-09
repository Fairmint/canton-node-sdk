# Canton Coin prepare actions

A wallet (`createWallet`, from `src/wallets`) builds the exact Canton Coin (Splice
`Amulet`) submission a party signs, without submitting it. Use it when the signer is elsewhere: an
external party's key, a Privy wallet, or an organization whose members approve each write.
`wallet.prepare(action)` reads fresh, checks, and returns `{ commands, disclosedContracts? }`; the
methods that submit (`planTransfer(...).submit()`, `createTransferPreapproval`,
`reclaimLockedTokens`) send the same thing.

## What is supported

| Action                            | `prepare` action                                                                    | Ledger command                                                         | Runnable example                       |
| --------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------- |
| Send Canton Coin                  | `{ type: 'transfer', request }` with `instrumentId: { admin: <DSO>, id: 'Amulet' }` | `TransferFactory_Transfer` on Scan's `ExternalPartyAmuletRules`        | `examples/canton-coin-transfer.ts`     |
| Request a Canton Coin preapproval | `{ type: 'createTransferPreapproval', instrumentAdmin: <DSO>, provider }`           | create `Splice.Wallet.TransferPreapproval:TransferPreapprovalProposal` | `examples/canton-coin-preapproval.ts`  |
| Release an expired lock           | `{ type: 'releaseExpiredLock', lockedHoldingCid }`                                  | `LockedAmulet_OwnerExpireLockV2`                                       | `examples/canton-coin-release-lock.ts` |
| Burn                              | none                                                                                | Splice has no holder burn for Amulet                                   |                                        |

Answering Canton Coin offers (accept, reject, withdraw) was already supported.

## Trust and refusals

- The DSO party must be known: `cantonCoin.dsoParty` when pinned, else Scan's `adminId`. While it
  is not, nothing is prepared (`RegistryResponseError`).
- A pinned DSO alone is enough for a preapproval request and a lock release: they ask Scan nothing.
  A transfer and an offer's choice context call Scan, so with a pinned DSO they first check that
  Scan's `adminId` is that DSO, and refuse while Scan is down or serves another one.
- A transfer spends only the party's unlocked `Amulet`s of that DSO. Scan's factory must be a
  disclosed `ExternalPartyAmuletRules`, whatever the transfer kind; anything else is refused before
  signing.
- A registrar's own DA instrument named `Amulet` still goes to DA's registry.
- A preapproval request is refused with `already-exists` while the party has a live Canton Coin
  `TransferPreapproval` or an open `TransferPreapprovalProposal`, whatever the provider.
- A lock release is refused for a lock that has not expired, one an active transfer offer names
  (withdraw the offer), and anything but the party's own locked Canton Coin.

## The submit window

Splice only requires `transfer.requestedAt` to be in the past (the wallet sets it a minute before
`prepare` runs). A prepared Canton Coin transfer can be submitted until its `executeBefore` (a day
after preparing by default) and while the contracts its choice context discloses are active (an
`ExternalPartyConfigState` is replaced about every 24 hours; `AmuletRules` changes with the DSO's
config). `CANTON_COIN_SUBMIT_WINDOW_MS` (24 hours) is an approximate upper bound, not a guarantee.
An approval flow (for example canton-privy-sdk's organizations) should close its approval window
well before it, with a margin for submission and clock skew, and prepare again if a disclosed
contract was archived.

## Preapproval provider

Canton Coin's `TransferPreapproval` is signed by the receiver, its provider and the DSO, and the
provider pays its fee. The wallet only files the request. `provider` (the `TransferPreapprovalOptions` field, added in 0.0.313; required for Canton Coin and
refused for DA tokens) is chosen by the caller: the SDK hard-codes no validator. A validator accepts a request automatically when its
operator is the provider and its participant hosts the receiver, so the hosting validator's
operator party (Validator API `GET /api/validator/v0/validator-user`) is the usual choice. Until
the provider accepts, transfers to the party still arrive as offers.

## Pages built on `walletTokens`

`walletTokens` reports Canton Coin's `capabilities.send` and `capabilities.preapprove` true, like a
DA Registry token's; `burn` and `answerMintOffers` are false. The empty entry
`includeEmptyCantonCoin` adds while the DSO is unconfirmed has `send` and `preapprove` false: it
has no DSO to act on. The SDK adds no rule about who may send what to whom, how much, or on which
network: those are the organization's decisions, and the deployment's network decides where it runs.

## Participants without DA packages

DA's registry templates are optional reads: a Splice-only participant (for example LocalNet) that has not vetted DA's utility packages still reads and prepares Canton Coin actions.

## Running the examples

```bash
export LEDGER_JSON_API_URL=http://localhost:3975 LEDGER_ACCESS_TOKEN=... PARTY_ID=...
export SCAN_URL=http://scan.localhost:4000/api/scan   # LocalNet only; omit on DevNet/MainNet
export CANTON_NETWORK=mainnet                          # MainNet only; the examples default to DevNet
npx tsx examples/canton-coin-transfer.ts <receiver> 1.5 "memo"
npx tsx examples/canton-coin-preapproval.ts <validator-operator-party>
npx tsx examples/canton-coin-release-lock.ts            # lists releasable locks
npx tsx examples/canton-coin-release-lock.ts <locked-holding-cid>
```

Each prints the submission and submits nothing. Prepare actions are available since `@fairmint/canton-node-sdk` 0.0.312. See also
[the README's wallet section](../README.md#token-actions-through-a-cip-0103-wallet).
