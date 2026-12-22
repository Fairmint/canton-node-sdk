/**
 * Browser-safe token wallet actions (DA Utility Registry, Canton Coin and configured token-standard registries) through
 * any CIP-0103 (Canton dApp API) wallet provider. In a browser bundle import `@fairmint/canton-node-sdk/wallets`, which
 * loads none of the SDK's Node dependencies; the package root also exports it as the `Wallets` namespace (for Node).
 *
 * - `discoverCip103Wallets()`: the CIP-0103 wallet extensions installed in the browser.
 * - `createCip103Session({ network })`: which wallet is connected, as which party (`connect`, `restore`, `disconnect`).
 * - `createWalletStore({ session })`: the page's observable state, typed actions (`act`), notices to show.
 * - `createWallet(...)`: one party's token actions, for code that does not need the store.
 * - `walletTokens(state)`: one entry per token with its balances, offers, preapproval and `capabilities`.
 * - `requestWalletOwnershipVerdict(...)`: the browser half of the ownership proof. The server half
 *   (`createWalletOwnershipChallenger`, `verifyWalletOwnership`, `verifyWalletProof`) is Node-only and exported from
 *   the package root.
 * - Error guards (`isWalletError`, `isWalletSubmitError`, …) match errors of any copy of this module, where `instanceof`
 *   does not; `describeWalletError` gives a sentence for the user.
 * - Display helpers return codes, not sentences: `formatTokenAmount`, `formatOfferExpiry`, `actionState`, …
 * - Every call that reads, fetches or acts takes an optional `signal` (`WalletCallOptions`).
 */
export {
  createCip103Session,
  type Cip103Session,
  type Cip103SessionOptions,
  type Cip103SessionState,
  type ConnectedWallet,
} from './session';
export {
  createWalletConnector,
  DEFAULT_RESTORE_TIMEOUT_MS,
  type WalletConnection,
  type WalletConnectResult,
  type WalletConnector,
  type WalletConnectorError,
  type WalletConnectorInput,
  type WalletConnectorSnapshot,
  type WalletConnectorStatus,
  type WalletOptionState,
} from './connector';
export {
  createWriteLatch,
  type WriteLatch,
  type WriteLatchHolder,
  type WriteLatchState,
  type WriteRunContext,
  type WriteRunOutcome,
} from './latch';
export { loopWalletOption, type LoopSdkLike, type LoopWalletOption, type LoopWalletOptionInput } from './loop';
export {
  extensionWalletOptions,
  type LiveWalletOption,
  type LoadedWalletOption,
  type WalletAvailability,
  type WalletOption,
  type WalletOptionInfo,
} from './options';
export type { StorageLike } from './storage';
export {
  actionState,
  canAct,
  createWalletStore,
  walletActionKey,
  type ActionOutcome,
  type ActionResultOf,
  type UnknownOutcome,
  type WalletAction,
  type WalletActionResults,
  type WalletNotice,
  type WalletStore,
  type WalletActionBlocker,
  type WalletBusyReason,
  type WalletStoreOptions,
  type WalletStoreRunOutcome,
  type WalletView,
} from './store';
export {
  createWallet,
  type BurnRequestOptions,
  type BurnRequestResult,
  type TransferOffers,
  type TransferPlan,
  type TransferPreapprovalOptions,
  type TransferRequest,
  type TransferResult,
  type Wallet,
  type WalletCallOptions,
  type WalletOptions,
  type WalletPrepareAction,
  type WalletState,
  type WithdrawExpiredResult,
  type WithdrawnOffer,
  type ReleasedLock,
  type ReclaimLockedTokensResult,
} from './wallet';
export { DEFAULT_SUBMIT_TIMEOUT_MS } from './cip103';
export type { Cip103Connection, Cip103EventListener, Cip103Provider, Cip103Request } from './cip103';
export {
  discoverCip103Wallets,
  INJECTED_WALLET_ID,
  type Cip103DiscoveryHost,
  type DiscoverCip103WalletsOptions,
  type DiscoveredWallet,
} from './discovery';
export {
  buildWalletOwnershipMessage,
  proveWalletOwnership,
  proveWalletProof,
  requestWalletOwnershipVerdict,
  type ProveWalletOwnershipOptions,
  type ProveWalletProofOptions,
  type RequestWalletOwnershipVerdictOptions,
  type WalletOwnershipChallenge,
  type WalletOwnershipChallengeFailure,
  type WalletOwnershipChallengeResponse,
  type WalletOwnershipFailure,
  type WalletOwnershipMessageFields,
  type WalletOwnershipProof,
  type WalletOwnershipVerdict,
} from './ownership';
export {
  buildWalletProofMessage,
  parseWalletProofMessage,
  WALLET_PROOF_FORMAT,
  WALLET_PROOF_MAX_MESSAGE_BYTES,
  WALLET_PROOF_MAX_MESSAGE_LENGTH,
  type WalletProofChallengeResponse,
  type WalletProofFields,
  type WalletProofFormat,
} from './wallet-proof';
export {
  DA_REGISTRY_REQUEST_TIMEOUT_MS,
  type DaNetwork,
  type DaRegistryOptions,
  type FetchLike,
  type TransferKind,
} from './da-utilities/client';
export {
  describeWalletError,
  isRegistryApiError,
  isRegistryResponseError,
  isWalletCancellation,
  isWalletError,
  isWalletOptionError,
  isWalletReadError,
  isWalletSignError,
  isWalletSubmitError,
  RegistryApiError,
  RegistryResponseError,
  WalletError,
  WalletOptionError,
  WalletReadError,
  WalletSignError,
  WalletSubmitError,
  type WalletErrorCode,
  type WalletErrorDescription,
  type WalletOptionErrorCode,
  type WalletSignErrorReason,
  type WalletSubmitCategory,
  type WalletSubmitErrorDetails,
  type WalletSubmitOutcome,
} from './errors';
export {
  coveringPreapproval,
  parseTokenStandardTransferOffer,
  partyMayAct,
  type TransferInstructionActionName,
  type TransferInstructionV1Status,
  type BurnRequest,
  type MintOffer,
  type PreapprovalScope,
  type TransferOffer,
  type TransferOfferRegistry,
  type TransferPreapproval,
} from './contracts';
export {
  isTransferOfferExpired,
  expiredUnclaimedLocks,
  selectWalletToken,
  walletTokens,
  type TokenCapabilities,
  type WalletToken,
  type WalletTokenOffer,
  type WalletTokensInput,
  type WalletTokensOptions,
} from './tokens';
export {
  describePreapprovalScope,
  formatOfferExpiry,
  formatTokenAmount,
  OFFER_EXPIRY_SOON_MS,
  shortCantonId,
  type OfferExpiry,
  type PreapprovalScopeDescription,
} from './format';
export {
  readSignature,
  SIGN_MESSAGE_MAX_BYTES,
  SIGN_MESSAGE_MIN_BYTES,
  validateSignMessage,
  type SignMessageProblem,
  type ValidateSignMessageOptions,
} from './sign-message';
export { MAX_TIMER_MS, withTimeout } from './abort';
export {
  isCantonCoin,
  type ConfiguredRegistries,
  type Holding,
  type HoldingSource,
  type InstrumentBalance,
  type InstrumentMetadata,
} from './holdings';
export {
  AMULET_INSTRUMENT_ID,
  AMULET_REGISTRY_BASE_URLS,
  AMULET_TEMPLATES,
  CANTON_COIN_METADATA,
  CANTON_COIN_SUBMIT_WINDOW_MS,
} from './amulet/constants';
export type { CantonCoinOptions } from './amulet/registry';
export {
  HOLDING_V1_INTERFACE_ID,
  readHoldingView,
  type HoldingView,
  type HoldingViewLock,
  type HoldingViewMetadata,
} from './holding-view';
export {
  HOLDING_V2_INTERFACE_ID,
  holdingV2ViewOf,
  readHoldingV2View,
  readTokenStandardAccount,
  type HoldingV2View,
  type TokenStandardAccount,
} from './holding-view';
export {
  createTokenRegistry,
  parseRegistryInstrument,
  TOKEN_REGISTRY_FIRST_WAIT_MS,
  TOKEN_REGISTRY_SNAPSHOT_WAIT_MS,
  TOKEN_STANDARD_INTERFACES,
  type RegistryInstrument,
  type TokenRegistry,
  type TokenRegistryOptions,
  type TokenStandardInterface,
  type TransferInstructionStandard,
} from './token-registry';
export {
  TOKEN_STANDARD_V1_SPECIAL_ACCOUNT_OWNER_STUB,
  TOKEN_STANDARD_V2_MINT_ACCOUNT_ID,
  TOKEN_STANDARD_V2_TRANSFER_INSTRUCTION_INTERFACE_ID,
} from '../utils/token-standard/v2/constants';
export type {
  CreateCommand,
  DisclosedContract,
  ExerciseCommand,
  InstrumentId,
  LedgerCommand,
  SubmitResult,
  WalletSubmission,
} from './types';
export { formatDecimalUnits, parseDecimalUnits } from './decimal';
