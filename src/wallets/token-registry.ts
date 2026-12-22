/**
 * Token-standard registries a wallet is given by URL and admin party: any CIP-56 / CIP-0112 registry beside Canton Coin
 * and DA's Utility Registry. Browser-safe: it uses an injectable `fetch` and sends only `content-type:
 * application/json`.
 *
 * Trust: a contract counts as the registry's only when the pinned admin (and every `requiredSignatories` party) signed
 * it, and, when `trustedTemplates` is set, when it is of one of those templates. The registry's own `adminId` only
 * checks that the URL serves that admin: until it matches, instrument metadata is ignored and choice contexts are
 * refused (fail closed).
 *
 * Endpoints, at the root of `url` (the token standard specs at Splice 0.6.14, `token-standard/<api>/openapi`):
 *
 * - Metadata V1 (there is no V2 metadata API): `GET /registry/metadata/v1/info` and `GET
 *   /registry/metadata/v1/instruments/{instrumentId}`;
 * - Transfer instruction V1 and V2: `POST
 *   /registry/transfer-instruction/{v1|v2}/{cid}/choice-contexts/{accept|reject|withdraw}`.
 */
import { MAX_TIMER_MS, throwIfAborted } from './abort';
import type { TransferInstructionAction } from './commands';
import {
  DA_REGISTRY_REQUEST_TIMEOUT_MS,
  globalFetch,
  parseChoiceContext,
  parseInstrumentMetadata,
  trimTrailingSlashes,
  type ChoiceContext,
  type FetchLike,
} from './da-utilities/client';
import { RegistryResponseError } from './errors';
import type { InstrumentMetadata } from './holdings';
import { instrumentKey } from './holdings';
import { isRecord, nonEmptyString } from './json';
import { cachedLookup, registryCaller, type CachedLookup } from './registry-http';
import { isTemplate } from './templates';
import type { ActiveContract, InstrumentId } from './types';
import {
  TOKEN_STANDARD_V1_HOLDING_INTERFACE_ID,
  TOKEN_STANDARD_V1_TRANSFER_INSTRUCTION_INTERFACE_ID,
} from '../utils/token-standard/v1/constants';
import {
  TOKEN_STANDARD_V2_HOLDING_INTERFACE_ID,
  TOKEN_STANDARD_V2_TRANSFER_INSTRUCTION_INTERFACE_ID,
} from '../utils/token-standard/v2/constants';

/** A token-standard registry, given by its URL and its admin party. */
export interface TokenRegistryOptions {
  /** The base URL that serves `/registry/...` at its root (a registry, or a proxy of one). */
  readonly url: string;
  /**
   * The registry's admin party: the `instrumentId.admin` of its instruments, which must sign its holdings and transfer
   * instructions. Pinned: the registry is only checked against it.
   */
  readonly adminParty: string;
  /** How errors and `describeWalletError` name the registry. Defaults to `The token registry at <url>`. */
  readonly name?: string;
  /**
   * Further parties that must have signed every holding and transfer instruction of the registry (for example the
   * operators it publishes). Default: the admin alone.
   */
  readonly requiredSignatories?: readonly string[];
  /**
   * The templates (package-name form, `#package-name:Module:Entity`) whose contracts count as the registry's. Default:
   * any template the admin signed. Set it to narrow the registry to the templates you reviewed.
   */
  readonly trustedTemplates?: readonly string[];
  /**
   * The token-standard interfaces the wallet reads the registry's contracts through. Default: every one of
   * {@link TOKEN_STANDARD_INTERFACES}. Name only the ones the registry uses: the V1 filters, for example, also match
   * Canton Coin's holdings and transfer instructions, which then count toward the participant's list limit even with
   * `cantonCoin: false`. An interface whose package the participant does not have is left out of a read
   * (`WalletState.registryInterfacesUnavailable`).
   */
  readonly interfaces?: readonly TokenStandardInterface[];
  /**
   * Full ids of further, non-standard interfaces the registry's holdings and transfer instructions implement
   * (`#package-name:Module:Entity` or `<package-id>:Module:Entity`). Their views are passed on raw as
   * `Holding.interfaceViews` and `TransferOffer.interfaceViews`, keyed by the id as given here, for a library outside
   * this SDK to decode; they never decide which contracts count. An interface whose package the participant does not
   * have is left out like a standard one. No two different ids, across all registries, may share a `Module:Entity`: the
   * ledger reports views by package id, so a view is matched by `Module:Entity` alone. Default: none.
   */
  readonly extraInterfaceIds?: readonly string[];
  /** Defaults to `globalThis.fetch`. Never another registry's `fetch`. */
  readonly fetch?: FetchLike;
  /** How long one request may take, in milliseconds. Defaults to {@link DA_REGISTRY_REQUEST_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
}

/** A token-standard interface a registry's contracts may implement. */
export type TokenStandardInterface =
  'holding-v2' | 'holding-v1' | 'transfer-instruction-v2' | 'transfer-instruction-v1';

/** What a registry without `interfaces` is read through. */
export const TOKEN_STANDARD_INTERFACES: readonly TokenStandardInterface[] = Object.freeze([
  'holding-v2',
  'holding-v1',
  'transfer-instruction-v2',
  'transfer-instruction-v1',
]);

/** Which version of the token standard's `TransferInstruction` interface a choice is exercised through. */
export type TransferInstructionStandard = 'v1' | 'v2';

/** An instrument as the registry's metadata API describes it (`GET /registry/metadata/v1/instruments/{id}`). */
export interface RegistryInstrument extends InstrumentMetadata {
  readonly id: string;
  /** The APIs the registry supports for it, with their minor versions (`splice-api-token-holding-v2` → 0). */
  readonly supportedApis: Readonly<Record<string, number>>;
  /** Decimal string, when the registry reports it. */
  readonly totalSupply?: string;
  readonly totalSupplyAsOf?: string;
}

/**
 * How long a snapshot waits for a registry lookup once the registry answered or failed before; a slower answer is still
 * cached for the next call.
 */
export const TOKEN_REGISTRY_SNAPSHOT_WAIT_MS = 1500;
/** How long a snapshot waits for the very first lookup of a registry (at most the registry's own `timeoutMs`). */
export const TOKEN_REGISTRY_FIRST_WAIT_MS = 5000;

/** One registry of {@link TokenRegistryOptions}. */
export interface TokenRegistry {
  readonly adminParty: string;
  readonly url: string;
  readonly name: string;
  readonly interfaces: readonly TokenStandardInterface[];
  readonly extraInterfaceIds: readonly string[];
  /** Whether `contract` is of a trusted template and signed by the admin and every required signatory. */
  trusts(contract: ActiveContract): boolean;
  /** The registry's `adminId`, undefined while unknown. Cached; a failure is asked again only after a back-off. */
  registryAdminId(signal?: AbortSignal, waitMs?: number): Promise<string | undefined>;
  /**
   * The instrument's entry at the registry, or undefined on any failure or while the registry is not confirmed to serve
   * the pinned admin. Cached; waits at most {@link TOKEN_REGISTRY_FIRST_WAIT_MS} for a first lookup and
   * {@link TOKEN_REGISTRY_SNAPSHOT_WAIT_MS} after that.
   */
  instrument(instrumentId: InstrumentId, signal?: AbortSignal): Promise<RegistryInstrument | undefined>;
  /**
   * Context to accept, reject or withdraw one of the registry's transfer instructions through `standard`'s endpoint.
   * Refused with `RegistryResponseError` unless the registry's `adminId` is confirmed to be the pinned admin.
   */
  transferInstructionContext(
    instructionCid: string,
    action: TransferInstructionAction,
    standard: TransferInstructionStandard,
    signal?: AbortSignal
  ): Promise<ChoiceContext>;
}

/** Test hooks of {@link createTokenRegistry}; not part of the public options. */
export interface TokenRegistryInternalOptions {
  /** The clock of the failure back-off, in milliseconds. Defaults to `Date.now`. */
  readonly now?: () => number;
}

function readSupportedApis(value: unknown): Record<string, number> | undefined {
  if (value === undefined) return {};
  if (!isRecord(value)) return undefined;
  const apis = Object.create(null) as Record<string, number>;
  for (const [api, version] of Object.entries(value)) {
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) return undefined;
    apis[api] = version;
  }
  return apis;
}

/** A metadata V1 `Instrument` of `id`, or undefined when the answer is of another instrument or malformed. */
export function parseRegistryInstrument(raw: unknown, id: string): RegistryInstrument | undefined {
  const metadata = parseInstrumentMetadata(raw, id);
  if (metadata === undefined || !isRecord(raw)) return undefined;
  const supportedApis = readSupportedApis(raw['supportedApis']);
  if (supportedApis === undefined) return undefined;
  const totalSupply = nonEmptyString(raw['totalSupply']);
  const totalSupplyAsOf = nonEmptyString(raw['totalSupplyAsOf']);
  return {
    id,
    ...metadata,
    supportedApis,
    ...(totalSupply !== undefined && { totalSupply }),
    ...(totalSupplyAsOf !== undefined && { totalSupplyAsOf }),
  };
}

function requireParty(value: unknown, field: string): string {
  const party = nonEmptyString(value);
  if (party === undefined) throw new TypeError(`${field} must be a non-empty party id`);
  return party;
}

/** Each once, in {@link TOKEN_STANDARD_INTERFACES} order; all of them when not given. */
function requireInterfaces(value: readonly TokenStandardInterface[] | undefined): readonly TokenStandardInterface[] {
  if (value === undefined) return TOKEN_STANDARD_INTERFACES;
  const known: readonly string[] = TOKEN_STANDARD_INTERFACES;
  if (!Array.isArray(value) || value.length === 0 || !value.every((entry) => known.includes(entry as string))) {
    throw new TypeError(`registries[].interfaces must name one or more of ${TOKEN_STANDARD_INTERFACES.join(', ')}`);
  }
  return Object.freeze(TOKEN_STANDARD_INTERFACES.filter((entry) => value.includes(entry)));
}

/**
 * `#package-name:Module:Entity` or `<package-id>:Module:Entity` (a package id is 64 lowercase hex digits; a module and
 * an entity are dotted Daml names).
 */
const FULL_INTERFACE_ID_PATTERN =
  /^(?:#[A-Za-z0-9][A-Za-z0-9._-]*|[0-9a-f]{64}):[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*:[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;

/** `Module:Entity` of a full interface id. */
const moduleEntity = (interfaceId: string): string => interfaceId.slice(interfaceId.indexOf(':') + 1);

/** The `Module:Entity` of each standard interface, which an extra id must not repeat. */
const STANDARD_INTERFACE_NAMES: ReadonlySet<string> = new Set(
  [
    TOKEN_STANDARD_V1_HOLDING_INTERFACE_ID,
    TOKEN_STANDARD_V2_HOLDING_INTERFACE_ID,
    TOKEN_STANDARD_V1_TRANSFER_INSTRUCTION_INTERFACE_ID,
    TOKEN_STANDARD_V2_TRANSFER_INSTRUCTION_INTERFACE_ID,
  ].map(moduleEntity)
);

/** Validated, each once, in order; empty when not given. */
function requireExtraInterfaceIds(value: readonly string[] | undefined): readonly string[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) throw new TypeError('registries[].extraInterfaceIds must be a list of interface ids');
  const ids: string[] = [];
  for (const entry of value as readonly unknown[]) {
    if (typeof entry !== 'string' || !FULL_INTERFACE_ID_PATTERN.test(entry)) {
      throw new TypeError(
        'registries[].extraInterfaceIds must be full interface ids (#package-name:Module:Entity or <package-id>:Module:Entity)'
      );
    }
    if (STANDARD_INTERFACE_NAMES.has(moduleEntity(entry))) {
      throw new TypeError(
        `registries[].extraInterfaceIds names the token-standard interface ${entry}: name standard interfaces in interfaces`
      );
    }
    if (!ids.includes(entry)) ids.push(entry);
  }
  refuseSharedModuleEntity(ids, 'registries[].extraInterfaceIds');
  return Object.freeze(ids);
}

/**
 * Throws when two different ids in `ids` share a `Module:Entity`: the ledger reports a view by package id, so a view of
 * one could be reported under the other.
 */
function refuseSharedModuleEntity(ids: readonly string[], field: string): void {
  const byName = new Map<string, string>();
  for (const id of ids) {
    const name = moduleEntity(id);
    const other = byName.get(name);
    if (other !== undefined && other !== id) {
      throw new TypeError(
        `${field} names ${other} and ${id}, which share the Module:Entity ${name}: a view is matched by Module:Entity, so name one`
      );
    }
    byName.set(name, id);
  }
}

export function createTokenRegistry(
  options: TokenRegistryOptions,
  internal: TokenRegistryInternalOptions = {}
): TokenRegistry {
  const adminParty = requireParty(options.adminParty, 'registries[].adminParty');
  if (nonEmptyString(options.url) === undefined) throw new TypeError('registries[].url must be a non-empty URL');
  const url = trimTrailingSlashes(options.url);
  const name = nonEmptyString(options.name) ?? `The token registry at ${url}`;
  const requiredSignatories = (options.requiredSignatories ?? []).map((party, index) =>
    requireParty(party, `registries[].requiredSignatories[${index}]`)
  );
  const trustedTemplates = options.trustedTemplates?.map((templateId) => {
    if (typeof templateId !== 'string' || !templateId.startsWith('#')) {
      throw new TypeError('registries[].trustedTemplates must be package-name form ids (#package-name:Module:Entity)');
    }
    return templateId;
  });
  const interfaces = requireInterfaces(options.interfaces);
  const extraInterfaceIds = requireExtraInterfaceIds(options.extraInterfaceIds);
  const timeoutMs = options.timeoutMs ?? DA_REGISTRY_REQUEST_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_MS) {
    throw new TypeError(
      `registries[].timeoutMs must be a positive finite number of milliseconds, at most ${MAX_TIMER_MS}`
    );
  }
  const now = internal.now ?? Date.now;
  const call = registryCaller({
    baseUrl: url,
    fetch: options.fetch ?? globalFetch('registries[].fetch'),
    timeoutMs,
    name,
  });
  const signers = [adminParty, ...requiredSignatories];
  const firstWaitMs = Math.min(timeoutMs, TOKEN_REGISTRY_FIRST_WAIT_MS);

  const admin = cachedLookup(async () => {
    const info = await call('GET', '/registry/metadata/v1/info', undefined, undefined);
    return isRecord(info) ? nonEmptyString(info['adminId']) : undefined;
  }, now);
  /** The `adminId`: the whole request on the very first lookup, a short wait after that. */
  async function registryAdminId(signal?: AbortSignal, waitMs?: number): Promise<string | undefined> {
    return admin.get(signal, waitMs ?? (admin.settled() ? TOKEN_REGISTRY_SNAPSHOT_WAIT_MS : firstWaitMs));
  }

  const instruments = new Map<string, CachedLookup<RegistryInstrument>>();
  function instrumentLookup(instrumentId: InstrumentId): CachedLookup<RegistryInstrument> {
    const key = instrumentKey(instrumentId);
    let entry = instruments.get(key);
    if (entry === undefined) {
      entry = cachedLookup(
        async () =>
          parseRegistryInstrument(
            await call(
              'GET',
              `/registry/metadata/v1/instruments/${encodeURIComponent(instrumentId.id)}`,
              undefined,
              undefined
            ),
            instrumentId.id
          ),
        now
      );
      instruments.set(key, entry);
    }
    return entry;
  }

  return {
    adminParty,
    url,
    name,
    interfaces,
    extraInterfaceIds,
    trusts: (contract) =>
      signers.every((party) => contract.signatories.includes(party)) &&
      (trustedTemplates === undefined || trustedTemplates.some((templateId) => isTemplate(contract, templateId))),
    registryAdminId,
    async instrument(instrumentId, signal) {
      throwIfAborted(signal);
      if (instrumentId.admin !== adminParty) return undefined;
      const lookup = instrumentLookup(instrumentId);
      const [confirmed, entry] = await Promise.all([
        registryAdminId(signal),
        lookup.get(signal, lookup.settled() ? TOKEN_REGISTRY_SNAPSHOT_WAIT_MS : firstWaitMs),
      ]);
      return confirmed === adminParty ? entry : undefined;
    },
    async transferInstructionContext(instructionCid, action, standard, signal) {
      // Fail closed: no context is asked for until the registry is confirmed to serve the pinned admin.
      const confirmed = await registryAdminId(signal, timeoutMs);
      if (confirmed === undefined) {
        throw new RegistryResponseError(
          `${name} could not be confirmed to serve the admin party ${adminParty} (its /registry/metadata/v1/info gave no adminId, failed or timed out). Nothing was submitted; try again shortly.`
        );
      }
      if (confirmed !== adminParty) {
        throw new RegistryResponseError(
          `${name} serves the admin party ${confirmed}, not the configured ${adminParty}: its url and adminParty name different registries. Nothing was submitted.`
        );
      }
      return parseChoiceContext(
        await call(
          'POST',
          `/registry/transfer-instruction/${standard}/${encodeURIComponent(instructionCid)}/choice-contexts/${action}`,
          { excludeDebugFields: true },
          signal
        )
      );
    },
  };
}

/**
 * The registries of `options`, by admin party. Throws a `TypeError` on an invalid entry or two entries for one admin
 * (wallets discover one registry URL per admin party).
 */
export function createTokenRegistries(
  options: readonly TokenRegistryOptions[] | undefined,
  internal: TokenRegistryInternalOptions = {}
): ReadonlyMap<string, TokenRegistry> {
  const registries = new Map<string, TokenRegistry>();
  if (options === undefined) return registries;
  if (!Array.isArray(options)) throw new TypeError('registries must be a list');
  for (const entry of options as readonly TokenRegistryOptions[]) {
    const registry = createTokenRegistry(entry, internal);
    if (registries.has(registry.adminParty)) {
      throw new TypeError(`registries names the admin party ${registry.adminParty} twice`);
    }
    registries.set(registry.adminParty, registry);
  }
  // Every registry's extra interfaces are read in one snapshot, so the rule holds across registries too.
  refuseSharedModuleEntity(
    [...registries.values()].flatMap((registry) => registry.extraInterfaceIds),
    'registries[].extraInterfaceIds'
  );
  return registries;
}
