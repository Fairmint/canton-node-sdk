import { randomUUID } from 'node:crypto';
import { type LedgerJsonApiClient } from '../../clients/ledger-json-api';
import { type ValidatorApiClient } from '../../clients/validator-api';
import { ApiError, OperationError, OperationErrorCode, ValidationError } from '../../core/errors';
import { isRecord } from '../../core/utils';
import { objectOrEmpty, readContractWithStateContractId, readRequiredString } from '../canton-response-utils';
import { executeExternalPartySignedTransaction } from '../external-signing/execute-external-party-signed-transaction';
import { type ExecuteExternalTransactionAndWaitResult } from '../external-signing/execute-external-transaction';
import { assertPartyKey } from '../external-signing/party-identity';
import { prepareExternalTransaction } from '../external-signing/prepare-external-transaction';
import { verifyParticipantPreparedTransaction } from '../external-signing/prepared-transaction';
import { findCreatedContractIds } from '../parsers/event-parser';
import { assertSingleConnectedSynchronizerId } from '../party-readiness';

export const EXTERNAL_PARTY_SETUP_PROPOSAL_TEMPLATE_ID = '#splice-amulet:Splice.AmuletRules:ExternalPartySetupProposal';
const TRANSFER_PREAPPROVAL_TEMPLATE_ID = '#splice-amulet:Splice.AmuletRules:TransferPreapproval';

const TRANSFER_PREAPPROVAL_SETUP_HASHING_SCHEME = 'HASHING_SCHEME_VERSION_V2';

/**
 * Clients for the setup: the validator creates and lists the `ExternalPartySetupProposal` and looks up the party's
 * `TransferPreapproval`; the Ledger API prepares and executes the party's acceptance as `userId`, which needs `actAs`
 * on the party (or the any-party read and execute rights).
 */
export interface ExternalPartyTransferPreapprovalSetupClients {
  readonly ledgerClient: LedgerJsonApiClient;
  readonly validatorClient: ValidatorApiClient;
  readonly userId: string;
}

export interface ExternalPartyTransferPreapprovalContract {
  readonly contractId: string;
  readonly raw: unknown;
}

export interface PrepareExternalPartyTransferPreapprovalSetupParams {
  /** Externally hosted party that will receive CC via transfer preapproval. */
  readonly partyId: string;
  /** Base64-encoded raw Ed25519 public key for partyId. */
  readonly publicKeyBase64: string;
  /** Request the participant's hashing details for troubleshooting. */
  readonly verboseHashing?: boolean;
}

export interface PreparedExternalPartyTransferPreapprovalSetup {
  readonly partyId: string;
  readonly publicKeyFingerprint: string;
  readonly alreadyPreapproved: boolean;
  readonly transferPreapprovalContractId: string | null;
  readonly setupProposalContractId: string | null;
  readonly preparedTransaction: string | null;
  /**
   * The hash to sign: recomputed from `preparedTransaction` (hashing scheme V2), which must act only as `partyId`; the
   * participant's answered hash must equal it.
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
}

export interface SubmittedExternalPartyTransferPreapprovalSetup {
  readonly partyId: string;
  readonly transferPreapprovalContractId: string;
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
 * Prepares the party's `ExternalPartySetupProposal_Accept` through the Ledger API, creating (or reusing) the
 * validator's setup proposal first. A party that already has a `TransferPreapproval` gets it back with nothing to
 * sign.
 */
export async function prepareExternalPartyTransferPreapprovalSetup(
  clients: ExternalPartyTransferPreapprovalSetupClients,
  params: PrepareExternalPartyTransferPreapprovalSetupParams
): Promise<PreparedExternalPartyTransferPreapprovalSetup> {
  validatePartyId('partyId', params.partyId);
  validatePartyId('userId', clients.userId);
  const publicKeyFingerprint = assertPartyKey({
    partyId: params.partyId,
    publicKeyBase64: params.publicKeyBase64,
  });
  const { validatorClient, ledgerClient } = clients;
  const alreadyPreapproved = (
    transferPreapproval: ExternalPartyTransferPreapprovalContract
  ): PreparedExternalPartyTransferPreapprovalSetup => ({
    partyId: params.partyId,
    publicKeyFingerprint,
    alreadyPreapproved: true,
    transferPreapprovalContractId: transferPreapproval.contractId,
    setupProposalContractId: null,
    preparedTransaction: null,
    preparedTransactionHashHex: null,
    hashingDetails: null,
    raw: {
      transferPreapproval: transferPreapproval.raw,
      setupProposal: null,
      prepared: null,
    },
  });

  const existingPreapproval = await lookupExternalPartyTransferPreapproval(validatorClient, params.partyId);
  if (existingPreapproval) return alreadyPreapproved(existingPreapproval);

  const setupResolution = await createOrReuseExternalPartySetupProposal(validatorClient, params.partyId);
  if (setupResolution.kind === 'already-preapproved') return alreadyPreapproved(setupResolution.transferPreapproval);

  const { proposal } = setupResolution;
  const synchronizerId = assertSingleConnectedSynchronizerId(
    await ledgerClient.getConnectedSynchronizers({ party: params.partyId })
  );
  const prepared = await prepareExternalTransaction({
    ledgerClient,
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
    commandId: `accept-external-party-setup-proposal-${randomUUID()}`,
    userId: clients.userId,
    actAs: [params.partyId],
    readAs: [params.partyId],
    synchronizerId,
    hashingSchemeVersion: TRANSFER_PREAPPROVAL_SETUP_HASHING_SCHEME,
    verboseHashing: params.verboseHashing ?? false,
  });
  // The party signs the hash recomputed from the participant's transaction, never the participant's word for it.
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
    preparedTransaction: verified.preparedTransaction,
    preparedTransactionHashHex: verified.preparedTransactionHashHex,
    hashingDetails: readOptionalString(prepared, 'hashingDetails'),
    raw: {
      transferPreapproval: null,
      setupProposal: proposal.raw,
      prepared,
    },
  };
}

/**
 * Verifies the party's signature, executes its prepared setup acceptance through the Ledger API and reads the
 * `TransferPreapproval` it created from that update.
 */
export async function submitExternalPartyTransferPreapprovalSetup(
  clients: ExternalPartyTransferPreapprovalSetupClients,
  params: SubmitExternalPartyTransferPreapprovalSetupParams
): Promise<SubmittedExternalPartyTransferPreapprovalSetup> {
  validatePartyId('partyId', params.partyId);
  const raw = await executeExternalPartySignedTransaction({
    ledgerClient: clients.ledgerClient,
    userId: clients.userId,
    partyId: params.partyId,
    publicKeyBase64: params.publicKeyBase64,
    preparedTransaction: params.preparedTransaction,
    preparedTransactionHashHex: params.preparedTransactionHashHex,
    signatureBase64: params.signatureBase64,
    hashingSchemeVersion: TRANSFER_PREAPPROVAL_SETUP_HASHING_SCHEME,
  });
  const updateId = readRequiredString(raw, 'updateId', 'transfer preapproval setup submit');
  const update = await clients.ledgerClient.getUpdateById({
    updateId,
    readAs: [params.partyId],
    templateIds: [TRANSFER_PREAPPROVAL_TEMPLATE_ID],
  });
  const [transferPreapprovalContractId] = findCreatedContractIds(update, TRANSFER_PREAPPROVAL_TEMPLATE_ID);
  if (!transferPreapprovalContractId) {
    throw new OperationError(
      'The setup acceptance did not create a TransferPreapproval',
      OperationErrorCode.MISSING_CONTRACT,
      { partyId: params.partyId, updateId }
    );
  }

  return {
    partyId: params.partyId,
    transferPreapprovalContractId,
    updateId,
    raw,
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
    if (contractId) return { contractId, raw: contract };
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
