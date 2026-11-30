/**
 * The Canton NFT Profile on Token Standard V2 (draft CIP, canton-foundation/cips#276) as a wallet reads it: the `Nft`
 * interface and its view, the profile's instrument ids (`cip-<nr>/id:nft/<collectionId>/<tokenId>`) and its
 * `cip-<nr>/nft-*` metadata keys, parsed for display and rendered for an issuer. Browser-safe and dependency-free.
 *
 * The CIP has no number yet, so every key and id carries the prefix {@link NFT_PROFILE_NAMESPACE} (`cip-tbd-nft/`), the
 * one constant to change when the CIP editor assigns it (the Daml side's `profileNamespace` in `NftProfileUtils`).
 *
 * An `Nft` view states what the registry undertakes (`uniqueness`, `revocable`, `supersedes`); it is not ledger proof,
 * and like any interface view it is the contract's own claim: trust comes from who signed the contract (the wallet
 * lists an item only when its registry is one the caller configured and that registry signed it).
 */
import { isRecord, nonEmptyString } from './json';
import { interfaceViewValue, type TokenStandardAccount } from './holding-view';
import type { Holding } from './holdings';
import { readInstrumentId } from './instrument';
import type { RegistryInstrument } from './token-registry';
import type { ActiveContract, InstrumentId } from './types';

/**
 * The `Nft` interface (`Splice.Api.Token.NonFungible.V1:Nft`) in package-name form. The package carries a
 * `fairmint-placeholder-` prefix until Splice publishes `splice-api-token-non-fungible-v1`; the module and interface
 * names are already the upstream ones.
 */
export const NFT_INTERFACE_ID =
  '#fairmint-placeholder-splice-api-token-non-fungible-v1:Splice.Api.Token.NonFungible.V1:Nft';

/** The `Nft` interface's read choice: any party the contract is disclosed to may call it. */
export const NFT_PUBLIC_FETCH_CHOICE = 'Nft_PublicFetch';

/** The prefix of every metadata key and instrument id the profile defines: `cip-<nr>/`, the CIP number still to come. */
export const NFT_PROFILE_NAMESPACE = 'cip-tbd-nft/';

/** The prefix of a conforming instrument id: `cip-<nr>/id:nft/`. */
export const NFT_ID_NAMESPACE = `${NFT_PROFILE_NAMESPACE}id:nft/`;

/** The `cip-<nr>/nft-*` metadata keys this version of the profile defines (section 7), by field. */
export const NFT_METADATA_KEYS = {
  /** Required. Display name of the item. */
  name: `${NFT_PROFILE_NAMESPACE}nft-name`,
  /** Optional. Short description. */
  description: `${NFT_PROFILE_NAMESPACE}nft-description`,
  /** Recommended. URI of a rendering. */
  image: `${NFT_PROFILE_NAMESPACE}nft-image`,
  /** Recommended. URI of a metadata document (ERC-721 metadata JSON schema recommended). */
  uri: `${NFT_PROFILE_NAMESPACE}nft-uri`,
  /** Optional. Hash of the document or asset: `<algorithm>:<hex>`, such as `sha256:<64 hex digits>`. */
  contentHash: `${NFT_PROFILE_NAMESPACE}nft-content-hash`,
  /** Optional. Opaque reference to access-controlled off-ledger content. */
  confidentialityRef: `${NFT_PROFILE_NAMESPACE}nft-confidentiality-ref`,
} as const;

/** A field of {@link NFT_METADATA_KEYS}. */
export type NftContentField = keyof typeof NFT_METADATA_KEYS;

/** The display data an item's holding `meta` carries under the profile's keys. Absent fields were not set. */
export type NftContent = Readonly<Partial<Record<NftContentField, string>>>;

/** Whether the holder may move the item (`NftMode`). Fixed for the life of the item. */
export type NftMode = 'transferable' | 'soulbound';

/** How the registry upholds that an instrument has at most one active holding (`NftUniqueness`). */
export type NftUniqueness = 'enforced' | 'policy';

/** An `NftView`. `uniqueness`, `revocable` and `supersedes` are the registry's statements; null makes no claim. */
export interface NftView {
  readonly mode: NftMode;
  readonly uniqueness: NftUniqueness | null;
  /** Whether the registry can burn the item without the owner's authority. */
  readonly revocable: boolean | null;
  /** The instrument this item replaces (a reissue), if any. */
  readonly supersedes: InstrumentId | null;
}

const MODES: Readonly<Record<string, NftMode>> = {
  NftMode_Transferable: 'transferable',
  NftMode_Soulbound: 'soulbound',
};
const UNIQUENESS: Readonly<Record<string, NftUniqueness>> = {
  NftUniqueness_Enforced: 'enforced',
  NftUniqueness_Policy: 'policy',
};

/** Own enumerable property of a lookup table only, so `constructor` or `__proto__` never match. */
const lookup = <T>(table: Readonly<Record<string, T>>, key: unknown): T | undefined =>
  typeof key === 'string' && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;

/**
 * An `NftView` as the Ledger JSON API encodes it (`{mode: 'NftMode_Soulbound', uniqueness: 'NftUniqueness_Policy' |
 * null, revocable: true | null, supersedes: {admin, id} | null}`), or undefined when it does not read.
 */
export function readNftView(value: unknown): NftView | undefined {
  if (!isRecord(value)) return undefined;
  const mode = lookup(MODES, value['mode']);
  const rawUniqueness = value['uniqueness'] ?? null;
  const uniqueness = rawUniqueness === null ? null : lookup(UNIQUENESS, rawUniqueness);
  const rawRevocable = value['revocable'] ?? null;
  const rawSupersedes = value['supersedes'] ?? null;
  const supersedes = rawSupersedes === null ? null : readInstrumentId(rawSupersedes);
  if (
    mode === undefined ||
    uniqueness === undefined ||
    (rawRevocable !== null && typeof rawRevocable !== 'boolean') ||
    (rawSupersedes !== null && supersedes === null)
  ) {
    return undefined;
  }
  return { mode, uniqueness, revocable: rawRevocable, supersedes };
}

/** The contract's one computed `Nft` view, or undefined (none, several, a failed computation, or malformed). */
export function nftViewOf(contract: Pick<ActiveContract, 'interfaceViews'>): NftView | undefined {
  return readNftView(interfaceViewValue(contract, NFT_INTERFACE_ID));
}

/** Whether the item may be offered for transfer: transferable (a soulbound item never is) and not locked. */
export function canOfferTransfer(item: { readonly nft?: NftView | undefined; readonly locked: boolean }): boolean {
  return item.nft?.mode !== 'soulbound' && !item.locked;
}

/** A profile instrument id split into its collection and token ids. */
export interface NftInstrumentIdParts {
  readonly collectionId: string;
  readonly tokenId: string;
}

/**
 * `cip-<nr>/id:nft/<collectionId>/<tokenId>`. Throws a `TypeError` on an empty id or a collection id with `/` (the
 * split would then be ambiguous); a token id may contain `/`.
 */
export function nftInstrumentIdText(collectionId: string, tokenId: string): string {
  if (collectionId.length === 0 || collectionId.includes('/')) {
    throw new TypeError('collectionId must be non-empty and must not contain "/"');
  }
  if (tokenId.length === 0) throw new TypeError('tokenId must be non-empty');
  return `${NFT_ID_NAMESPACE}${collectionId}/${tokenId}`;
}

/**
 * The collection and token ids of a conforming instrument id (split at the first `/` after the prefix: a collection id
 * has none, a token id may), or null when the id is not of the profile's form.
 */
export function parseNftInstrumentId(id: string): NftInstrumentIdParts | null {
  if (!id.startsWith(NFT_ID_NAMESPACE)) return null;
  const rest = id.slice(NFT_ID_NAMESPACE.length);
  const separator = rest.indexOf('/');
  if (separator <= 0 || separator === rest.length - 1) return null;
  return { collectionId: rest.slice(0, separator), tokenId: rest.slice(separator + 1) };
}

const CONTENT_FIELDS = Object.keys(NFT_METADATA_KEYS) as NftContentField[];
const DEFINED_KEYS = new Set<string>(Object.values(NFT_METADATA_KEYS));
const ALGORITHM_PATTERN = /^[a-z0-9-]+$/;
const HEX_PATTERN = /^[0-9a-fA-F]+$/;

/** Why a `cip-<nr>/nft-content-hash` value is malformed, or null when it is `<algorithm>:<hex>`. */
function contentHashProblem(value: string): string | null {
  const separator = value.indexOf(':');
  const algorithm = separator < 0 ? value : value.slice(0, separator);
  const hex = separator < 0 ? '' : value.slice(separator + 1);
  const wellFormed =
    ALGORITHM_PATTERN.test(algorithm) && HEX_PATTERN.test(hex) && (algorithm !== 'sha256' || hex.length === 64);
  return wellFormed
    ? null
    : `meta: ${NFT_METADATA_KEYS.contentHash} must be <algorithm>:<hex>, such as sha256:<64 hex digits>`;
}

/**
 * The problems of a holding's `meta` under the profile (section 7), as the Daml `nftMetaProblems` reports them: the
 * name is required, the defined keys are non-empty, the content hash is well formed, and no undefined `cip-<nr>/nft-*`
 * key is written (reserved for later versions). Keys under other prefixes are not checked. Empty when it conforms.
 */
export function nftMetadataProblems(values: Readonly<Record<string, string>>): string[] {
  const entries = Object.entries(values);
  const problems: string[] = [];
  if (!Object.prototype.hasOwnProperty.call(values, NFT_METADATA_KEYS.name)) {
    problems.push(`meta: ${NFT_METADATA_KEYS.name} is required`);
  }
  for (const [key, value] of entries) {
    if (DEFINED_KEYS.has(key) && value.length === 0) problems.push(`meta: ${key} must be non-empty`);
  }
  for (const [key] of entries) {
    if (key.startsWith(`${NFT_PROFILE_NAMESPACE}nft-`) && !DEFINED_KEYS.has(key)) {
      problems.push(`meta: ${key} is reserved for later versions of the profile`);
    }
  }
  const hash = Object.prototype.hasOwnProperty.call(values, NFT_METADATA_KEYS.contentHash)
    ? values[NFT_METADATA_KEYS.contentHash]
    : undefined;
  const hashProblem = hash === undefined ? null : contentHashProblem(hash);
  if (hashProblem !== null) problems.push(hashProblem);
  return problems;
}

/**
 * The display data among a holding's `meta` values: each defined `cip-<nr>/nft-*` key that is set and non-empty, by
 * field. Other keys are ignored; the values are the registry's text, unchecked (an image or document URI may be
 * anything: check its scheme before loading it).
 */
export function readNftContent(values: Readonly<Record<string, string>>): NftContent {
  const content: Partial<Record<NftContentField, string>> = {};
  for (const field of CONTENT_FIELDS) {
    const key = NFT_METADATA_KEYS[field];
    const value = Object.prototype.hasOwnProperty.call(values, key) ? nonEmptyString(values[key]) : undefined;
    if (value !== undefined) content[field] = value;
  }
  return content;
}

/**
 * The `meta` values an issuer writes for `content` (only the fields set), checked against the profile: a `TypeError`
 * naming every problem (a missing name, an empty value, a malformed content hash) when it does not conform.
 */
export function renderNftMetadata(content: NftContent): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of CONTENT_FIELDS) {
    const value = content[field];
    if (value !== undefined) values[NFT_METADATA_KEYS[field]] = value;
  }
  const problems = nftMetadataProblems(values);
  if (problems.length > 0) throw new TypeError(problems.join('; '));
  return values;
}

/** A Canton NFT Profile item the wallet party holds, as `WalletState.nfts` lists it. */
export interface NftItem {
  readonly contractId: string;
  readonly instrumentId: InstrumentId;
  readonly owner: string;
  /** The CIP-0112 account, when the holding was read through its `HoldingV2` view. */
  readonly account?: TokenStandardAccount;
  readonly locked: boolean;
  readonly synchronizerId?: string;
  readonly nft: NftView;
  /** The holding's `meta` values, all of them. */
  readonly meta: Readonly<Record<string, string>>;
  /** The display data under the profile's `cip-<nr>/nft-*` keys. */
  readonly content: NftContent;
  /** The collection and token ids, when the instrument id has the profile's form. */
  readonly idParts: NftInstrumentIdParts | null;
  /** Whether the wallet may offer the item for transfer (see {@link canOfferTransfer}): never for a soulbound item. */
  readonly transferable: boolean;
  /** How the wallet names the item's registry (`TokenRegistryOptions.name`). */
  readonly registryName: string;
  /** The registry's entry for the instrument (looked up by id at its registry), when it answered. */
  readonly registryInstrument?: RegistryInstrument;
}

/** The item a holding is, or null when it carries no `Nft` view (it is then an ordinary token). */
export function nftItemOf(
  holding: Holding,
  registryName: string,
  registryInstrument?: RegistryInstrument
): NftItem | null {
  const { nft } = holding;
  if (nft === undefined) return null;
  const meta = holding.meta ?? {};
  return {
    contractId: holding.contractId,
    instrumentId: holding.instrumentId,
    owner: holding.owner,
    ...(holding.account !== undefined && { account: holding.account }),
    locked: holding.locked,
    ...(holding.synchronizerId !== undefined && { synchronizerId: holding.synchronizerId }),
    nft,
    meta,
    content: readNftContent(meta),
    idParts: parseNftInstrumentId(holding.instrumentId.id),
    transferable: canOfferTransfer(holding),
    registryName,
    ...(registryInstrument !== undefined && { registryInstrument }),
  };
}
