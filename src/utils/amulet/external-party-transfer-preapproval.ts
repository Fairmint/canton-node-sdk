import { randomUUID } from 'node:crypto';
import { type LedgerJsonApiClient } from '../../clients/ledger-json-api';
import { type ValidatorApiClient } from '../../clients/validator-api';
import { ApiError, ValidationError } from '../../core/errors';
import { isRecord } from '../../core/utils';
import { objectOrEmpty, readContractWithStateContractId, readRequiredString } from '../canton-response-utils';
import { executeExternalPartySignedTransaction } from '../external-signing/execute-external-party-signed-transaction';
import { type ExecuteExternalTransactionAndWaitResult } from '../external-signing/execute-external-transaction';
import { assertPartyKey } from '../external-signing/party-identity';
import { prepareExternalTransaction } from '../external-signing/prepare-external-transaction';
import { verifyParticipantPreparedTransaction } from '../external-signing/prepared-transaction';
import { extractEventsFromTransaction, qualifiedTemplateName } from '../parsers';
import { assertSingleConnectedSynchronizerId } from '../party-readiness';

export const EXTERNAL_PARTY_SETUP_PROPOSAL_TEMPLATE_ID = '#splice-amulet:Splice.AmuletRules:ExternalPartySetupProposal';
const TRANSFER_PREAPPROVAL_TEMPLATE_ID = '#splice-amulet:Splice.AmuletRules:TransferPreapproval';

/** The hashing scheme a setup acceptance is prepared, verified and executed under (the Ledger default). */
const TRANSFER_PREAPPROVAL_SETUP_HASHING_SCHEME = 'HASHING_SCHEME_VERSION_V2';

export interface ExternalPartyTransferPreapprovalContract {
  readonly contractId: string;
  /** The synchronizer the contract is assigned to, when the validator reported it. */
  readonly synchronizerId?: string;
  readonly raw: unknown;
}

export interface PrepareExternalPartyTransferPreapprovalSetupParams {
  readonly ledgerClient: LedgerJsonApiClient;
  /** Ledger user that prepares the acceptance: it needs `CanActAs` on `partyId`, or `CanReadAsAnyParty`. */
  readonly userId: string;
  /** Externally hosted party that will receive CC via transfer preapproval. */
  readonly partyId: string;
  /** Base64-encoded raw Ed25519 public key for partyId. */
  readonly publicKeyBase64: string;
  /** Request the participant's hashing details for troubleshooting. */
  readonly verboseHashing?: boolean;
  /** Default: `accept-external-party-setup-<uuid>`. */
  readonly commandId?: string;
}

export interface PreparedExternalPartyTransferPreapprovalSetup {
  readonly partyId: string;
  readonly publicKeyFingerprint: string;
  readonly alreadyPreapproved: boolean;
  readonly transferPreapprovalContractId: string | null;
  readonly setupProposalContractId: string | null;
  /** The synchronizer the acceptance was prepared for; `null` when nothing was prepared. */
  readonly synchronizerId: string | null;
  readonly preparedTransaction: string | null;
  /**
   * The hash to sign: recomputed from `preparedTransaction` (hashing scheme V2), which must act only as `partyId` under
   * the requested command id and synchronizer; the participant's hash must equal it.
   */
  readonly preparedTransactionHashHex: string | null;
  readonly hashingDetails: string | null;
  readonly raw: {
    readonly transferPreapproval: unknown | null;
    readonly setupProposal: unknown | null;
    readonly prepared: unknown | null;
  };
}

export interface SubmitExternalPartyTransferPreapprovalSetupParams {
  readonly ledgerClient: LedgerJsonApiClient;
  /**
   * Ledger user that executes the acceptance: it needs `CanActAs` on `partyId`, or `CanReadAsAnyParty` plus
   * `CanExecuteAsAnyParty`.
   */
  readonly userId: string;
  /** Externally hosted party that signed the prepared setup acceptance. */
  readonly partyId: string;
  /** Base64-encoded raw Ed25519 public key for partyId. */
  readonly publicKeyBase64: string;
  /** Base64-encoded prepared transaction returned by prepareExternalPartyTransferPreapprovalSetup. */
  readonly preparedTransaction: string;
  /**
   * Hex-encoded hash returned by prepareExternalPartyTransferPreapprovalSetup: it must be the hash of
   * `preparedTransaction` (recomputed here), which must act only as `partyId`.
   */
  readonly preparedTransactionHashHex: string;
  /** Base64-encoded Ed25519 signature over preparedTransactionHashHex. */
  readonly signatureBase64: string;
  readonly submissionId?: string;
  /**
   * Bound on the read of the committed update that finds the new `TransferPreapproval` (default
   * {@link TRANSFER_PREAPPROVAL_SETUP_UPDATE_READ_TIMEOUT_MS}). When it elapses the result carries a `null` contract id,
   * so a stalled read cannot hold back the result of an acceptance that already executed.
   */
  readonly updateReadTimeoutMs?: number;
}

export const TRANSFER_PREAPPROVAL_SETUP_UPDATE_READ_TIMEOUT_MS = 10_000;

export interface SubmittedExternalPartyTransferPreapprovalSetup {
  readonly partyId: string;
  /**
   * `null` means the setup executed but the contract id could not be read from the update; look it up with
   * `lookupExternalPartyTransferPreapproval`.
   */
  readonly transferPreapprovalContractId: string | null;
  readonly updateId: string;
  readonly raw: ExecuteExternalTransactionAndWaitResult;
}

export interface SendWalletTransferToPreapprovedPartyParams {
  /** Receiver party with an existing TransferPreapproval contract. */
  readonly receiverPartyId: string;
  /** CC amount to send. */
  readonly amount: string;
  /** Idempotency key accepted by Canton for this wallet send. */
  readonly deduplicationId: string;
  /** Optional transfer description. */
  readonly description?: string | null;
}

export interface SentWalletTransferToPreapprovedParty {
  readonly receiverPartyId: string;
  readonly amount: string;
  readonly description: string | null;
  readonly deduplicationId: string;
}

export async function lookupExternalPartyTransferPreapproval(
  validatorClient: ValidatorApiClient,
  partyId: string
): Promise<ExternalPartyTransferPreapprovalContract | null> {
  validatePartyId('partyId', partyId);
  try {
    const response = await validatorClient.lookupTransferPreapprovalByParty({ partyId });
    const transferPreapproval = objectOrEmpty(objectOrEmpty(response)['transfer_preapproval']);
    const contractId = readContractWithStateContractId(transferPreapproval);
    return contractId ? { contractId, raw: transferPreapproval } : null;
  } catch (error) {
    if (isApiStatus(error, 404)) return null;
    throw error;
  }
}

/**
 * Prepares the party's acceptance of its validator's `ExternalPartySetupProposal` (creating the proposal when there is
 * none) through Ledger interactive submission, for the party's key to sign. The validator client finds or creates the
 * proposal and reports an existing preapproval; the acceptance itself is prepared as `userId` on the party's
 * synchronizer and refused unless it acts only as the party under the requested command id and synchronizer.
 */
export async function prepareExternalPartyTransferPreapprovalSetup(
  validatorClient: ValidatorApiClient,
  params: PrepareExternalPartyTransferPreapprovalSetupParams
): Promise<PreparedExternalPartyTransferPreapprovalSetup> {
  validatePartyId('partyId', params.partyId);
  const publicKeyFingerprint = assertPartyKey({
    partyId: params.partyId,
    publicKeyBase64: params.publicKeyBase64,
  });
  if (params.commandId !== undefined && (!params.commandId.trim() || params.commandId !== params.commandId.trim())) {
    throw new ValidationError('commandId must be non-blank and have no leading or trailing whitespace', {
      commandId: params.commandId,
    });
  }
  const existingPreapproval = await lookupExternalPartyTransferPreapproval(validatorClient, params.partyId);
  if (existingPreapproval) {
    return {
      partyId: params.partyId,
      publicKeyFingerprint,
      alreadyPreapproved: true,
      transferPreapprovalContractId: existingPreapproval.contractId,
      setupProposalContractId: null,
      synchronizerId: null,
      preparedTransaction: null,
      preparedTransactionHashHex: null,
      hashingDetails: null,
      raw: {
        transferPreapproval: existingPreapproval.raw,
        setupProposal: null,
        prepared: null,
      },
    };
  }

  const setupResolution = await createOrReuseExternalPartySetupProposal(validatorClient, params.partyId);
  if (setupResolution.kind === 'already-preapproved') {
    return {
      partyId: params.partyId,
      publicKeyFingerprint,
      alreadyPreapproved: true,
      transferPreapprovalContractId: setupResolution.transferPreapproval.contractId,
      setupProposalContractId: null,
      synchronizerId: null,
      preparedTransaction: null,
      preparedTransactionHashHex: null,
      hashingDetails: null,
      raw: {
        transferPreapproval: setupResolution.transferPreapproval.raw,
        setupProposal: null,
        prepared: null,
      },
    };
  }

  const { proposal } = setupResolution;
  const synchronizerId =
    proposal.synchronizerId ??
    assertSingleConnectedSynchronizerId(await params.ledgerClient.getConnectedSynchronizers({ party: params.partyId }));
  const prepared = await prepareExternalTransaction({
    ledgerClient: params.ledgerClient,
    userId: params.userId,
    commands: [
      {
        ExerciseCommand: {
          templateId: EXTERNAL_PARTY_SETUP_PROPOSAL_TEMPLATE_ID,
          contractId: proposal.contractId,
          choice: 'ExternalPartySetupProposal_Accept',
          choiceArgument: {},
        },
      },
    ],
    commandId: params.commandId ?? `accept-external-party-setup-${randomUUID()}`,
    actAs: [params.partyId],
    readAs: [params.partyId],
    synchronizerId,
    hashingSchemeVersion: TRANSFER_PREAPPROVAL_SETUP_HASHING_SCHEME,
    verboseHashing: params.verboseHashing ?? false,
    packageIdSelectionPreference: [],
  });
  // The party signs the hash recomputed from the prepared transaction, never the participant's word for it.
  const verified = await verifyParticipantPreparedTransaction({
    operation: 'transfer preapproval setup prepare',
    preparedTransaction: readRequiredString(prepared, 'preparedTransaction', 'transfer preapproval setup prepare'),
    preparedTransactionHash: prepared.preparedTransactionHash,
    hashingScheme: TRANSFER_PREAPPROVAL_SETUP_HASHING_SCHEME,
    answeredHashingScheme: prepared.hashingSchemeVersion,
    expected: { actAs: [params.partyId], commandId: prepared.commandId, synchronizerId },
  });

  return {
    partyId: params.partyId,
    publicKeyFingerprint,
    alreadyPreapproved: false,
    transferPreapprovalContractId: null,
    setupProposalContractId: proposal.contractId,
    synchronizerId,
    preparedTransaction: verified.preparedTransaction,
    preparedTransactionHashHex: verified.preparedTransactionHashHex,
    hashingDetails: readOptionalString(prepared, 'hashingDetails'),
    raw: {
      transferPreapproval: null,
      setupProposal: proposal.raw,
      prepared: objectOrEmpty(prepared),
    },
  };
}

/**
 * Verifies the party's signature over the prepared setup acceptance and executes it through the Ledger JSON API, then
 * reads the `TransferPreapproval` the acceptance created from the update. Never throws once the execution succeeded;
 * the contract id is `null` when the update cannot be read or holds no matching contract.
 */
export async function submitExternalPartyTransferPreapprovalSetup(
  params: SubmitExternalPartyTransferPreapprovalSetupParams
): Promise<SubmittedExternalPartyTransferPreapprovalSetup> {
  validatePartyId('partyId', params.partyId);
  const executed = await executeExternalPartySignedTransaction({
    ledgerClient: params.ledgerClient,
    userId: params.userId,
    partyId: params.partyId,
    publicKeyBase64: params.publicKeyBase64,
    preparedTransaction: params.preparedTransaction,
    preparedTransactionHashHex: params.preparedTransactionHashHex,
    signatureBase64: params.signatureBase64,
    hashingSchemeVersion: TRANSFER_PREAPPROVAL_SETUP_HASHING_SCHEME,
    ...(params.submissionId !== undefined ? { submissionId: params.submissionId } : {}),
  });
  // The acceptance is committed: a failed read must not surface as an error, or a retry would re-execute it.
  let transferPreapprovalContractId: string | null = null;
  const timeoutMs = params.updateReadTimeoutMs ?? TRANSFER_PREAPPROVAL_SETUP_UPDATE_READ_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // The race bounds the read even if the client does not honour the abort.
    const update = await Promise.race([
      params.ledgerClient.getUpdateById(
        {
          updateId: executed.updateId,
          readAs: [params.partyId],
          templateIds: [TRANSFER_PREAPPROVAL_TEMPLATE_ID],
        },
        { signal: controller.signal }
      ),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error('TransferPreapproval update read timed out'));
        }, timeoutMs);
      }),
    ]);
    transferPreapprovalContractId = findCreatedTransferPreapprovalContractId(update, params.partyId);
  } catch {
    transferPreapprovalContractId = null;
  } finally {
    clearTimeout(timer);
  }

  return {
    partyId: params.partyId,
    transferPreapprovalContractId,
    updateId: executed.updateId,
    raw: executed,
  };
}

export async function sendWalletTransferToPreapprovedParty(
  validatorClient: ValidatorApiClient,
  params: SendWalletTransferToPreapprovedPartyParams
): Promise<SentWalletTransferToPreapprovedParty> {
  validatePartyId('receiverPartyId', params.receiverPartyId);
  const amount = normalizeAmountString(params.amount);
  const description = normalizeDescription(params.description);
  const deduplicationId = params.deduplicationId.trim();
  if (!deduplicationId) {
    throw new ValidationError('deduplicationId is required');
  }

  await validatorClient.transferPreapprovalSend({
    receiver_party_id: params.receiverPartyId,
    amount,
    deduplication_id: deduplicationId,
    ...(description ? { description } : {}),
  });

  return {
    receiverPartyId: params.receiverPartyId,
    amount,
    description,
    deduplicationId,
  };
}

type ExternalPartySetupProposalResolution =
  | {
      readonly kind: 'proposal';
      readonly proposal: ExternalPartyTransferPreapprovalContract;
    }
  | {
      readonly kind: 'already-preapproved';
      readonly transferPreapproval: ExternalPartyTransferPreapprovalContract;
    };

async function createOrReuseExternalPartySetupProposal(
  validatorClient: ValidatorApiClient,
  partyId: string
): Promise<ExternalPartySetupProposalResolution> {
  const existingProposal = await findExternalPartySetupProposal(validatorClient, partyId);
  if (existingProposal) return { kind: 'proposal', proposal: existingProposal };

  try {
    const response = await validatorClient.createExternalPartySetupProposal({ user_party_id: partyId });
    return { kind: 'proposal', proposal: { contractId: response.contract_id, raw: response } };
  } catch (error) {
    if (!isApiStatus(error, 409)) throw error;

    const existingPreapproval = await lookupExternalPartyTransferPreapproval(validatorClient, partyId);
    if (existingPreapproval) {
      return { kind: 'already-preapproved', transferPreapproval: existingPreapproval };
    }
    const proposal = await findExternalPartySetupProposal(validatorClient, partyId);
    if (proposal) return { kind: 'proposal', proposal };
    throw error;
  }
}

async function findExternalPartySetupProposal(
  validatorClient: ValidatorApiClient,
  partyId: string
): Promise<ExternalPartyTransferPreapprovalContract | null> {
  const response = await validatorClient.listExternalPartySetupProposals();
  const sourceContracts = objectOrEmpty(response)['contracts'];
  const contracts = Array.isArray(sourceContracts) ? sourceContracts : [];
  for (const contract of contracts) {
    if (!isRecord(contract)) continue;
    const contractRecord = objectOrEmpty(contract['contract']);
    const payload = objectOrEmpty(contractRecord['payload']);
    if (payload['user'] !== partyId) continue;
    const contractId = readContractWithStateContractId(contract);
    if (!contractId) continue;
    const domainId = contract['domain_id'];
    return {
      contractId,
      ...(typeof domainId === 'string' && domainId.trim() ? { synchronizerId: domainId } : {}),
      raw: contract,
    };
  }
  return null;
}

/**
 * A `TransferPreapproval` the update created for `partyId`, signed by its receiver, provider and dso as the template
 * requires, three distinct parties. The party's own signature cannot authorize a look-alike that names itself as
 * provider or dso, so one needs two other parties' signatures. It does not check that dso is the real DSO party or that
 * provider is the proposal's validator.
 */
function findCreatedTransferPreapprovalContractId(update: unknown, partyId: string): string | null {
  for (const created of extractEventsFromTransaction(update).created) {
    if (qualifiedTemplateName(created.templateId) !== 'Splice.AmuletRules:TransferPreapproval') continue;
    const { receiver, provider, dso } = created.createArgument;
    if (receiver !== partyId || typeof provider !== 'string' || typeof dso !== 'string') continue;
    if (new Set([receiver, provider, dso]).size !== 3) continue;
    const signatories = created.signatories ?? [];
    if ([receiver, provider, dso].every((party) => signatories.includes(party))) return created.contractId;
  }
  return null;
}

function validatePartyId(name: string, value: string): void {
  if (!value.trim()) {
    throw new ValidationError(`${name} is required`);
  }
  if (value !== value.trim()) {
    throw new ValidationError(`${name} must not include leading or trailing whitespace`, {
      [name]: value,
    });
  }
}

const CANTON_DECIMAL_AMOUNT_PATTERN = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;

function normalizeAmountString(amount: string): string {
  if (typeof amount !== 'string') {
    throw new ValidationError('amount must be a decimal string', { amount });
  }
  const normalized = amount.trim();
  if (!normalized) {
    throw new ValidationError('amount is required', { amount });
  }
  if (!CANTON_DECIMAL_AMOUNT_PATTERN.test(normalized) || /^0(?:\.0+)?$/.test(normalized)) {
    throw new ValidationError('amount must be a positive decimal amount', { amount });
  }
  return normalized;
}

function normalizeDescription(description: string | null | undefined): string | null {
  const normalized = description?.trim();
  if (!normalized) return null;
  return normalized;
}

function readOptionalString(source: unknown, key: string): string | null {
  const value = objectOrEmpty(source)[key];
  return typeof value === 'string' && value.trim() ? value : null;
}

function isApiStatus(error: unknown, status: number): boolean {
  if (error instanceof ApiError) return error.status === status;
  return isRecord(error) && error['status'] === status;
}
