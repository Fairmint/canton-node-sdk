/**
 * Browser-safe Canton external-party directory: finds every party a key controls on one participant, over the Ledger
 * JSON API. The package root also exports it as the `ExternalParties` namespace.
 *
 * Listings and lookups throw canton-protocol's `ExternalPartyDiscoveryError` (match it with
 * `isExternalPartyDiscoveryError` from `@fairmint/canton-protocol/party`); invalid options and `noteAllocated` IDs are
 * its `CantonProtocolError`. Import key fingerprint, party ID and discovery helpers from that package too.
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
