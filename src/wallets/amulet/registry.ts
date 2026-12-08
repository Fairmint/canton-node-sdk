/**
 * Canton Coin's CIP-56 registry, served by Scan (no auth, CORS open on the SV Scans checked): the one place a wallet
 * learns which DSO party is genuine, Canton Coin's metadata, and the choice contexts to accept, reject or withdraw a
 * Canton Coin transfer offer (an `AmuletTransferInstruction`). Browser-safe: it uses an injectable `fetch` and sends
 * only `content-type: application/json`.
 *
 * Trust: the DSO party is `CantonCoinOptions.dsoParty` when pinned (no registry answer is trusted for it), else the
 * registry's `adminId` (the registry is then the trust anchor, as DA's Utilities API is for DA's operator). While
 * neither is known (the registry failed, is slow or is backing off), no Canton Coin is confirmed: holdings and offers
 * are left out, never shown for any DSO that signed them. With a pinned DSO, the registry's own `adminId` is still read
 * (once, when its metadata or a choice context is first needed) to check it serves that DSO: a registry of another DSO
 * (another network) has its metadata ignored and its choice contexts refused, so a misconfiguration fails with a clear
 * error before anything is submitted; a registry whose `adminId` cannot be read is refused the same way (fail closed).
 *
 * Endpoints: the token standard metadata V1 (`GET /registry/metadata/v1/info`, `GET
 * /registry/metadata/v1/instruments/Amulet`) and transfer-instruction V1 (`POST
 * /registry/transfer-instruction/v1/transfer-factory`, `POST
 * /registry/transfer-instruction/v1/{cid}/choice-contexts/{action}`) specs, at the root of a Scan URL. A validator's
 * authenticated scan proxy (`/api/validator/v0/scan-proxy`) serves the same paths; an app that proxies it passes its
 * own `registryUrl` and `fetch`.
 */
import { throwIfAborted } from '../abort';
import type { TransferInstructionAction, TransferSpec } from '../commands';
import {
  globalFetch,
  parseChoiceContext,
  parseInstrumentMetadata,
  parseTransferFactory,
  transferFactoryRequestBody,
  trimTrailingSlashes,
  type ChoiceContext,
  type DaNetwork,
  type FetchLike,
  type TransferFactory,
} from '../da-utilities/client';
import { RegistryResponseError } from '../errors';
import type { InstrumentMetadata } from '../holdings';
import { isRecord, nonEmptyString } from '../json';
import { cachedLookup, registryCaller } from '../registry-http';
import { AMULET_INSTRUMENT_ID, AMULET_REGISTRY_BASE_URLS, CANTON_COIN_METADATA } from './constants';

/** How a wallet recognises Canton Coin and reaches its registry. Every field is optional: `{}` is a working setup. */
export interface CantonCoinOptions {
  /**
   * The DSO party of the wallet's network. Pinned, it is the only DSO whose Canton Coin counts and the registry is
   * never asked for it. Unset: the registry's `adminId` is trusted.
   */
  readonly dsoParty?: string;
  /**
   * The base URL of the DSO's CIP-56 registry (a Scan URL, or a proxy of one serving `/registry/...` at its root).
   * Defaults to SV-1's Scan of the wallet's network ({@link AMULET_REGISTRY_BASE_URLS}). The registry is asked only when
   * the party has Canton Coin (holdings or transfer offers), and for the choice context of a Canton Coin offer it
   * answers.
   */
  readonly registryUrl?: string;
  /**
   * Defaults to `globalThis.fetch`. Never the wallet's `registry.fetch`: that one was given for DA's Utilities API and
   * may add headers or route requests meant for that host only.
   */
  readonly fetch?: FetchLike;
}

/** How `describeWalletError` names this registry when it answers an error. */
export const AMULET_REGISTRY_NAME = 'The Canton Coin registry (Scan)';

/** A registry request still unanswered after this long is aborted and counts as a failure. */
export const AMULET_REGISTRY_REQUEST_TIMEOUT_MS = 5000;
/**
 * How long a snapshot waits for a registry lookup once the registry answered or failed before; a slower answer is still
 * cached for the next call. The very first DSO lookup waits for its request in full instead (at most
 * {@link AMULET_REGISTRY_REQUEST_TIMEOUT_MS}), so a cold Scan does not report Canton Coin unavailable on a first load.
 */
export const AMULET_SNAPSHOT_WAIT_MS = 1500;

/** Canton Coin's registry for one wallet: one DSO resolution, one fail-closed policy, shared by holdings and offers. */
export interface AmuletRegistry {
  /** The pinned DSO party, else the registry's `adminId` once it answered; undefined while neither is known. */
  knownDsoParty(): string | undefined;
  /**
   * The DSO party: pinned, else the registry's `adminId`, looked up once and cached. Undefined when it cannot be
   * confirmed: the lookup failed or timed out (it is asked again only after a back-off) or did not answer within
   * `waitMs`. Default wait: the whole request on the very first lookup, else {@link AMULET_SNAPSHOT_WAIT_MS} (the answer
   * is still cached when it comes).
   */
  dsoParty(signal?: AbortSignal, waitMs?: number): Promise<string | undefined>;
  /**
   * Canton Coin's metadata: the registry's answer once the registry is confirmed to serve the DSO (its `adminId` is the
   * DSO party), else {@link CANTON_COIN_METADATA}. Runs its lookups in parallel and waits for them as `dsoParty` does,
   * so a snapshot that asks for both concurrently waits once.
   */
  instrumentMetadata(signal?: AbortSignal): Promise<InstrumentMetadata>;
  /**
   * Context to accept, reject or withdraw a Canton Coin transfer instruction. With a pinned DSO, refused with
   * `RegistryResponseError` (nothing submitted) unless the registry's `adminId` is confirmed to be that DSO: another
   * party, no `adminId`, or a failed or timed-out lookup all refuse.
   */
  transferInstructionContext(
    instructionCid: string,
    action: TransferInstructionAction,
    signal?: AbortSignal
  ): Promise<ChoiceContext>;
  /**
   * The transfer factory (Splice's `ExternalPartyAmuletRules`) for a Canton Coin transfer, with its choice context and
   * how it will run (`direct` when the receiver has a Canton Coin `TransferPreapproval`, `self`, else `offer`). Refused
   * like {@link transferInstructionContext} while a pinned DSO is not confirmed.
   */
  transferFactory(transfer: TransferSpec, signal?: AbortSignal): Promise<TransferFactory>;
}

/** Test hooks of {@link createAmuletRegistry}; not part of the public options. */
export interface AmuletRegistryInternalOptions {
  /** The clock of the failure back-off, in milliseconds. Defaults to `Date.now`. */
  readonly now?: () => number;
}

/** Canton Coin's registry on `network`, as `options` configure it. */
export function createAmuletRegistry(
  network: DaNetwork,
  options: CantonCoinOptions = {},
  internal: AmuletRegistryInternalOptions = {}
): AmuletRegistry {
  const { dsoParty: pinnedOption, registryUrl: urlOption } = options;
  if (pinnedOption !== undefined && nonEmptyString(pinnedOption) === undefined) {
    throw new TypeError('cantonCoin.dsoParty must be a non-empty party id');
  }
  if (urlOption !== undefined && nonEmptyString(urlOption) === undefined) {
    throw new TypeError('cantonCoin.registryUrl must be a non-empty URL');
  }
  const pinned = pinnedOption;
  const baseUrl = trimTrailingSlashes(urlOption ?? AMULET_REGISTRY_BASE_URLS[network]);
  const fetchFn = options.fetch ?? globalFetch('cantonCoin.fetch');
  const now = internal.now ?? Date.now;

  /** One registry request, aborted after {@link AMULET_REGISTRY_REQUEST_TIMEOUT_MS}. */
  const call = registryCaller({
    baseUrl,
    fetch: fetchFn,
    timeoutMs: AMULET_REGISTRY_REQUEST_TIMEOUT_MS,
    name: AMULET_REGISTRY_NAME,
  });

  const registryAdmin = cachedLookup(async () => {
    const info = await call('GET', '/registry/metadata/v1/info', undefined, undefined);
    return isRecord(info) ? nonEmptyString(info['adminId']) : undefined;
  }, now);
  const registryMetadata = cachedLookup(
    async () =>
      parseInstrumentMetadata(
        await call(
          'GET',
          `/registry/metadata/v1/instruments/${encodeURIComponent(AMULET_INSTRUMENT_ID)}`,
          undefined,
          undefined
        ),
        AMULET_INSTRUMENT_ID
      ),
    now
  );

  /** The registry's `adminId`: the whole request on the very first lookup, a short wait after that. */
  async function registryAdminId(signal: AbortSignal | undefined, waitMs?: number): Promise<string | undefined> {
    const wait = waitMs ?? (registryAdmin.settled() ? AMULET_SNAPSHOT_WAIT_MS : AMULET_REGISTRY_REQUEST_TIMEOUT_MS);
    return registryAdmin.get(signal, wait);
  }

  async function dsoParty(signal?: AbortSignal, waitMs?: number): Promise<string | undefined> {
    throwIfAborted(signal);
    return pinned ?? registryAdminId(signal, waitMs);
  }

  /**
   * Fail closed with a pinned DSO: nothing is asked of the registry (and nothing submitted) until its `adminId` is
   * confirmed to be the pinned DSO. An unanswered or failed lookup (including during its back-off) refuses as well.
   */
  async function requireServesPinned(signal: AbortSignal | undefined): Promise<void> {
    if (pinned === undefined) return;
    const admin = await registryAdminId(signal, AMULET_REGISTRY_REQUEST_TIMEOUT_MS);
    if (admin === undefined) {
      throw new RegistryResponseError(
        `${AMULET_REGISTRY_NAME} at ${baseUrl} could not be confirmed to serve the pinned cantonCoin.dsoParty ${pinned} (its /registry/metadata/v1/info gave no adminId, failed or timed out). Nothing was submitted; try again shortly.`
      );
    }
    if (admin !== pinned) {
      throw new RegistryResponseError(
        `${AMULET_REGISTRY_NAME} at ${baseUrl} serves the DSO party ${admin}, not the pinned cantonCoin.dsoParty ${pinned}: cantonCoin.registryUrl and cantonCoin.dsoParty name different networks. Nothing was submitted.`
      );
    }
  }

  return {
    knownDsoParty: () => pinned ?? registryAdmin.known(),
    dsoParty,
    async instrumentMetadata(signal) {
      throwIfAborted(signal);
      // Both lookups run at once: unpinned, the admin lookup is the DSO lookup a snapshot already waits for (shared).
      const [admin, metadata] = await Promise.all([
        registryAdminId(signal, pinned === undefined ? undefined : AMULET_SNAPSHOT_WAIT_MS),
        registryMetadata.get(signal, AMULET_SNAPSHOT_WAIT_MS),
      ]);
      // A registry not confirmed to serve the DSO (another network's, or not answering) has its metadata ignored.
      return metadata !== undefined && admin !== undefined && admin === (pinned ?? admin)
        ? metadata
        : CANTON_COIN_METADATA;
    },
    async transferInstructionContext(instructionCid, action, signal) {
      await requireServesPinned(signal);
      return parseChoiceContext(
        await call(
          'POST',
          `/registry/transfer-instruction/v1/${encodeURIComponent(instructionCid)}/choice-contexts/${action}`,
          { excludeDebugFields: true },
          signal
        )
      );
    },
    async transferFactory(transfer, signal) {
      await requireServesPinned(signal);
      return parseTransferFactory(
        await call(
          'POST',
          '/registry/transfer-instruction/v1/transfer-factory',
          transferFactoryRequestBody(transfer.instrumentId.admin, transfer),
          signal
        )
      );
    },
  };
}
