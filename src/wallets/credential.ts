/**
 * The `Credential` interface of the draft Credentials Standard (canton-foundation/cips#204, "Credential Record API") as
 * a wallet reads it. Browser-safe and dependency-free.
 *
 * A `CredentialView` is the contract's own claim, and `Credential_Get` returns no signatories, so the view alone proves
 * nothing: the wallet lists a credential only when its `admin` is a registry the caller configured, that registry and
 * the credential's `issuer` signed the contract (see `createWallet`'s `registries`).
 */
import { isRecord, nonEmptyString } from './json';
import {
  readHoldingViewMetadata,
  readLedgerTimestamp,
  interfaceViewValue,
  type HoldingViewMetadata,
} from './holding-view';
import type { ActiveContract } from './types';

/**
 * The `Credential` interface (`Splice.Api.Credential.RecordV1:Credential`) in package-name form. The package carries a
 * `fairmint-placeholder-` prefix until Splice releases `splice-api-credential-record-v1`; the module and interface
 * names are already the upstream ones.
 */
export const CREDENTIAL_INTERFACE_ID =
  '#fairmint-placeholder-splice-api-credential-record-v1:Splice.Api.Credential.RecordV1:Credential';

/** A claim of a credential. A null `subject` means the claim is about the holder. */
export interface CredentialClaim {
  readonly subject: string | null;
  /** Namespaced: `<DNS name or cip-<nr>>/<property>`. */
  readonly property: string;
  readonly value: string;
}

/** A `CredentialView`, its fields checked for shape only. Times are ISO 8601, null when unset. */
export interface CredentialView {
  readonly admin: string;
  readonly issuer: string;
  readonly holder: string;
  readonly claims: readonly CredentialClaim[];
  readonly validFrom: string | null;
  readonly validUntil: string | null;
  readonly createdAt: string | null;
  /** When the registry may archive the record (not the credential's validity). */
  readonly expiresAt: string | null;
  /** The groups of parties that may jointly revoke the credential. */
  readonly revokableBy: ReadonlyArray<readonly string[]>;
  readonly meta: HoldingViewMetadata;
}

/** A credential the wallet party holds, as `WalletState.credentials` lists it. */
export interface CredentialItem extends CredentialView {
  readonly contractId: string;
  /**
   * Whether the holder alone may revoke it (`revokableBy` has a group of just the holder). The wallet offers no revoke
   * action; this is for display.
   */
  readonly holderCanRevoke: boolean;
}

/** `Optional Time`: null, an ISO 8601 timestamp, or undefined when it is neither. */
function readOptionalTime(value: unknown): string | null | undefined {
  return value === null || value === undefined ? null : readLedgerTimestamp(value);
}

function readClaim(value: unknown): CredentialClaim | undefined {
  if (!isRecord(value)) return undefined;
  const rawSubject = value['subject'] ?? null;
  const subject = rawSubject === null ? null : nonEmptyString(rawSubject);
  const property = nonEmptyString(value['property']);
  const claimValue = value['value'];
  if (subject === undefined || property === undefined || typeof claimValue !== 'string') return undefined;
  return { subject, property, value: claimValue };
}

function readPartyGroups(value: unknown): Array<readonly string[]> | undefined {
  if (!Array.isArray(value)) return undefined;
  const groups: Array<readonly string[]> = [];
  for (const group of value) {
    if (!Array.isArray(group) || !group.every((party) => nonEmptyString(party) !== undefined)) return undefined;
    groups.push(group as string[]);
  }
  return groups;
}

/** A `CredentialView` as the Ledger JSON API encodes it, or undefined when any field is missing or malformed. */
export function readCredentialView(value: unknown): CredentialView | undefined {
  if (!isRecord(value)) return undefined;
  const admin = nonEmptyString(value['admin']);
  const issuer = nonEmptyString(value['issuer']);
  const holder = nonEmptyString(value['holder']);
  const rawClaims = value['claims'];
  const claims = Array.isArray(rawClaims) ? rawClaims.map(readClaim) : undefined;
  const validFrom = readOptionalTime(value['validFrom']);
  const validUntil = readOptionalTime(value['validUntil']);
  const createdAt = readOptionalTime(value['createdAt']);
  const expiresAt = readOptionalTime(value['expiresAt']);
  const revokableBy = readPartyGroups(value['revokableBy']);
  const meta = readHoldingViewMetadata(value['meta']);
  if (
    admin === undefined ||
    issuer === undefined ||
    holder === undefined ||
    claims === undefined ||
    claims.includes(undefined) ||
    validFrom === undefined ||
    validUntil === undefined ||
    createdAt === undefined ||
    expiresAt === undefined ||
    revokableBy === undefined ||
    meta === undefined
  ) {
    return undefined;
  }
  return {
    admin,
    issuer,
    holder,
    claims: claims.filter((claim): claim is CredentialClaim => claim !== undefined),
    validFrom,
    validUntil,
    createdAt,
    expiresAt,
    revokableBy,
    meta,
  };
}

/** The contract's one computed `Credential` view, or undefined. */
export function credentialViewOf(contract: Pick<ActiveContract, 'interfaceViews'>): CredentialView | undefined {
  return readCredentialView(interfaceViewValue(contract, CREDENTIAL_INTERFACE_ID));
}

/** The value of the claim `property` about `subject` (null: about the holder), or undefined when there is none. */
export function credentialClaim(
  credential: Pick<CredentialView, 'claims'>,
  property: string,
  subject: string | null = null
): string | undefined {
  return credential.claims.find((claim) => claim.property === property && claim.subject === subject)?.value;
}
