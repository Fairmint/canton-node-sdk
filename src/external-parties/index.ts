/**
 * Browser-safe Canton external-party directory: "find every party this key controls" on one participant, over the
 * Ledger JSON API. Import `@fairmint/canton-node-sdk/external-parties` in a browser bundle (it loads
 * `@fairmint/canton-protocol/party` and none of the SDK's Node dependencies); the package root also exports it as the
 * `ExternalParties` namespace.
 *
 * The directory's listings and lookups throw canton-protocol's `ExternalPartyDiscoveryError` (match it with
 * `isExternalPartyDiscoveryError`, from `@fairmint/canton-protocol/party` 0.2.0 or later as your own dependency: any
 * such copy matches, the brand is registered); invalid options and `noteAllocated` IDs are its `CantonProtocolError`.
 * Key fingerprints, party IDs and `discoverExternalParties` over any list and lookup callbacks are canton-protocol's:
 * import them from `@fairmint/canton-protocol/party`.
 */
export {
  createExternalPartyDirectory,
  type ExternalPartyDirectory,
  type ExternalPartyDirectoryEntry,
  type ExternalPartyDirectoryListing,
  type ExternalPartyDirectoryLedgerClient,
  type ExternalPartyDirectoryOptions,
  type ExternalPartyDirectoryRequestConfig,
  type ExternalPartyFound,
  type ExternalPartyKey,
} from './directory';
