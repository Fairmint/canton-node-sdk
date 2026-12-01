import { type LedgerJsonApiClient } from '../../clients/ledger-json-api';
import {
  isDefiniteCantonMutationRejection,
  normalizeCantonError,
  OperationError,
  readCantonDefiniteAnswer,
  ValidationError,
  type NormalizedCantonErrorDetails,
} from '../../core/errors';
import { isAbortError } from '../../core/http/abort';
import { runWithAbortSignal } from '../../core/utils/abort';
import { checkPartySynchronizerReadiness, type PartySynchronizerReadiness } from '../party-readiness';
import { assertPartyKey } from './party-identity';
import { readMatchingExternalPartyDetails } from './external-party-details';
import { DEFAULT_CANTON_IDENTITY_PROVIDER_ID } from './external-party-onboarding';

export type ExternalPartyOnboardingState = 'not-found' | 'allocated' | 'in-flight' | 'ready' | 'unknown';

interface ExternalPartyOnboardingStatusBase {
  readonly state: ExternalPartyOnboardingState;
  readonly partyId: string;
  readonly publicKeyFingerprint: string;
  readonly synchronizerId: string;
  readonly exists: boolean | null;
  readonly ready: boolean;
}

export interface ExternalPartyNotFoundStatus extends ExternalPartyOnboardingStatusBase {
  readonly state: 'not-found';
  readonly exists: false;
  readonly ready: false;
  readonly partyDetails: null;
}

export interface ExternalPartyInFlightStatus extends ExternalPartyOnboardingStatusBase {
  readonly state: 'in-flight';
  readonly exists: true;
  readonly ready: false;
  readonly partyDetails: Record<string, unknown>;
  readonly readiness: PartySynchronizerReadiness;
}

export interface ExternalPartyAllocatedStatus extends ExternalPartyOnboardingStatusBase {
  readonly state: 'allocated';
  readonly exists: true;
  readonly ready: false;
  readonly partyDetails: Record<string, unknown>;
  readonly readiness: PartySynchronizerReadiness;
}

export interface ExternalPartyReadyStatus extends ExternalPartyOnboardingStatusBase {
  readonly state: 'ready';
  readonly exists: true;
  readonly ready: true;
  readonly partyDetails: Record<string, unknown>;
  readonly readiness: PartySynchronizerReadiness;
}

export interface ExternalPartyUnknownStatus extends ExternalPartyOnboardingStatusBase {
  readonly state: 'unknown';
  readonly exists: boolean | null;
  readonly ready: false;
  readonly failedAt: 'party-details' | 'readiness';
  readonly failure: ExternalPartyStatusFailure;
  readonly partyDetails?: Record<string, unknown>;
}

export type ExternalPartyOnboardingStatus =
  | ExternalPartyNotFoundStatus
  | ExternalPartyAllocatedStatus
  | ExternalPartyInFlightStatus
  | ExternalPartyReadyStatus
  | ExternalPartyUnknownStatus;

export interface ExternalPartyStatusFailure {
  readonly name: string;
  readonly message: string;
  readonly status?: number;
  readonly code?: string;
  readonly context?: unknown;
}

export interface ReconcileExternalPartyOnboardingOptions {
  readonly ledgerClient: LedgerJsonApiClient;
  readonly partyId: string;
  readonly publicKeyBase64: string;
  readonly synchronizerId: string;
  readonly identityProviderId?: string;
  readonly participantId?: string;
  /** Set false when local observation, rather than local submit permission, is the intended terminal state. */
  readonly expectSubmitReady?: boolean;
  /** Cancels pending reconciliation reads. */
  readonly signal?: AbortSignal;
}

/**
 * Reconciles external-party visibility and submit readiness without relying on allocation error text.
 *
 * `in-flight` means the party is allocated locally but has not yet become submission-capable on the requested
 * synchronizer. `unknown` preserves transport/API uncertainty instead of incorrectly treating it as absence.
 */
export async function reconcileExternalPartyOnboarding(
  options: ReconcileExternalPartyOnboardingOptions
): Promise<ExternalPartyOnboardingStatus> {
  const publicKeyFingerprint = assertPartyKey({
    partyId: options.partyId,
    publicKeyBase64: options.publicKeyBase64,
  });
  const base = {
    partyId: options.partyId,
    publicKeyFingerprint,
    synchronizerId: options.synchronizerId,
  };

  let partyDetails: Record<string, unknown>;
  const partyDetailsAbortError = reconciliationAborted(options, 'party-details');
  const createPartyDetailsAbortError = (): ValidationError => partyDetailsAbortError;
  try {
    const raw = await runWithAbortSignal(
      options.signal,
      createPartyDetailsAbortError,
      // Preserve the ledger promise's exact settlement order relative to abort.
      // eslint-disable-next-line @typescript-eslint/promise-function-async
      () =>
        options.ledgerClient.getPartyDetails({
          party: options.partyId,
          identityProviderId: options.identityProviderId ?? DEFAULT_CANTON_IDENTITY_PROVIDER_ID,
        })
    );
    const matched = readMatchingExternalPartyDetails(raw, options.partyId);
    if (!matched) {
      return {
        ...base,
        state: 'unknown',
        exists: null,
        ready: false,
        failedAt: 'party-details',
        failure: {
          name: 'UnexpectedCantonResponse',
          message: 'Canton party details response did not contain the requested party',
        },
      };
    }
    partyDetails = matched;
  } catch (error) {
    if (error === partyDetailsAbortError) throw error;
    if (readErrorStatus(error) === 404) {
      return {
        ...base,
        state: 'not-found',
        exists: false,
        ready: false,
        partyDetails: null,
      };
    }
    return {
      ...base,
      state: 'unknown',
      exists: null,
      ready: false,
      failedAt: 'party-details',
      failure: normalizeStatusFailure(error),
    };
  }

  const readinessAbortError = reconciliationAborted(options, 'readiness');
  const createReadinessAbortError = (): ValidationError => readinessAbortError;
  try {
    const readiness = await runWithAbortSignal(
      options.signal,
      createReadinessAbortError,
      // Preserve the readiness promise's exact settlement order relative to abort.
      // eslint-disable-next-line @typescript-eslint/promise-function-async
      () =>
        checkPartySynchronizerReadiness({
          ledgerClient: options.ledgerClient,
          party: options.partyId,
          synchronizerId: options.synchronizerId,
          ...(options.participantId !== undefined ? { participantId: options.participantId } : {}),
        })
    );
    if (readiness.ready) {
      return {
        ...base,
        state: 'ready',
        exists: true,
        ready: true,
        partyDetails,
        readiness,
      };
    }
    if (options.expectSubmitReady === false) {
      return {
        ...base,
        state: 'allocated',
        exists: true,
        ready: false,
        partyDetails,
        readiness,
      };
    }
    return {
      ...base,
      state: 'in-flight',
      exists: true,
      ready: false,
      partyDetails,
      readiness,
    };
  } catch (error) {
    if (error === readinessAbortError) throw error;
    return {
      ...base,
      state: 'unknown',
      exists: true,
      ready: false,
      failedAt: 'readiness',
      failure: normalizeStatusFailure(error),
      partyDetails,
    };
  }
}

function reconciliationAborted(
  options: ReconcileExternalPartyOnboardingOptions,
  step: 'party-details' | 'readiness'
): ValidationError {
  return new ValidationError('Canton external-party reconciliation was aborted', {
    partyId: options.partyId,
    synchronizerId: options.synchronizerId,
    step,
  });
}

/**
 * `already-exists` only once a lookup confirmed the party (see {@link reconcileExternalPartyAllocationFailure}): a 409
 * `ALREADY_EXISTS` on its own is `ambiguous`, since the conflict may be about something other than this party (a
 * topology transaction still in flight, another request), and the party may not be there.
 */
export type ExternalPartyAllocationFailureKind = 'already-exists' | 'definite-rejection' | 'ambiguous';

export interface ExternalPartyAllocationFailure {
  readonly kind: ExternalPartyAllocationFailureKind;
  readonly definite: boolean;
  readonly shouldReconcile: boolean;
  readonly status?: number;
  readonly code?: string;
  readonly details: ExternalPartyStatusFailure;
}

/**
 * Classifies allocation failures from structured SDK/Canton fields, never from localized error messages. A 409
 * `ALREADY_EXISTS` is `ambiguous` here (reconcile it): only {@link reconcileExternalPartyAllocationFailure}, once its
 * lookup found the party, reports `already-exists`.
 */
export function classifyExternalPartyAllocationFailure(error: unknown): ExternalPartyAllocationFailure {
  const details = normalizeStatusFailure(error);
  if (isAbortError(error)) {
    return {
      kind: 'definite-rejection',
      definite: true,
      shouldReconcile: false,
      details,
    };
  }
  if (isAlreadyExistsAnswer(details)) {
    return {
      kind: 'ambiguous',
      definite: false,
      shouldReconcile: true,
      status: 409,
      code: 'ALREADY_EXISTS',
      details,
    };
  }

  const definiteAnswer = readCantonDefiniteAnswer(error);
  const definite =
    definiteAnswer ??
    (error instanceof ValidationError || error instanceof OperationError || isDefiniteCantonMutationRejection(error));
  return {
    kind: definite ? 'definite-rejection' : 'ambiguous',
    definite,
    shouldReconcile: !definite,
    ...(details.status !== undefined ? { status: details.status } : {}),
    ...(details.code !== undefined ? { code: details.code } : {}),
    details,
  };
}

/** The ledger's answer that the allocation conflicts with something that exists; not proof the party does. */
function isAlreadyExistsAnswer(details: ExternalPartyStatusFailure): boolean {
  return details.status === 409 && details.code === 'ALREADY_EXISTS';
}

export interface ReconcileExternalPartyAllocationFailureOptions extends ReconcileExternalPartyOnboardingOptions {
  readonly error: unknown;
}

export interface ExternalPartyAllocationReconciliation {
  readonly failure: ExternalPartyAllocationFailure;
  readonly status: ExternalPartyOnboardingStatus;
}

/**
 * Returns one structured allocation failure plus the currently observable party lifecycle state. A 409 `ALREADY_EXISTS`
 * is reported as `already-exists` (definite) only when the lookup found the party; otherwise it stays `ambiguous`, with
 * the ledger's status and code.
 */
export async function reconcileExternalPartyAllocationFailure(
  options: ReconcileExternalPartyAllocationFailureOptions
): Promise<ExternalPartyAllocationReconciliation> {
  const failure = classifyExternalPartyAllocationFailure(options.error);
  const status = await reconcileExternalPartyOnboarding(options);
  if (isAlreadyExistsAnswer(failure.details) && status.exists === true) {
    return { failure: { ...failure, kind: 'already-exists', definite: true }, status };
  }
  return { failure, status };
}

function normalizeStatusFailure(error: unknown): ExternalPartyStatusFailure {
  const normalized = normalizeCantonError(error);
  if (normalized) return toStatusFailure(normalized);
  if (error instanceof Error) {
    return { name: error.name, message: error.message };
  }
  return { name: 'UnknownError', message: describeUnknownFailure(error) };
}

function describeUnknownFailure(error: unknown): string {
  if (typeof error === 'string') return error;
  try {
    const serialized: unknown = JSON.stringify(error);
    if (typeof serialized === 'string') return serialized;
  } catch {
    // Fall through when the thrown value is not JSON-serializable.
  }
  try {
    return String(error);
  } catch {
    return 'Unserializable thrown value';
  }
}

function toStatusFailure(details: NormalizedCantonErrorDetails): ExternalPartyStatusFailure {
  return {
    name: details.name,
    message: details.message,
    ...(details.status !== undefined ? { status: details.status } : {}),
    ...(details.code !== undefined ? { code: details.code } : {}),
    ...(details.context !== undefined ? { context: details.context } : {}),
  };
}

function readErrorStatus(error: unknown): number | undefined {
  return normalizeCantonError(error)?.status;
}
