import { type LedgerJsonApiClient } from '../../clients/ledger-json-api';
import { type SubmitAndWaitForTransactionResponse } from '../../clients/ledger-json-api/operations';
import { EnvLoader } from '../../core/config/EnvLoader';
import { OperationError, OperationErrorCode } from '../../core/errors';
import { deduplicationPeriodFromMs } from '../external-signing/execute-external-transaction';
import { extractEventsFromTransaction, hasTemplateName } from '../parsers';

const FIXED_COMMAND_ID_DEDUPLICATION_MS = 10 * 60 * 1000;

export interface CreateTransferOfferParams {
  /** Ledger client for submitting commands. */
  readonly ledgerClient: LedgerJsonApiClient;
  /** Receiver party ID. */
  readonly receiverPartyId: string;
  /** Amount to transfer. */
  readonly amount: string;
  /** Description for the transfer. */
  readonly description: string;
  /** When the offer expires (defaults to 24 hours from now). */
  readonly expiresAt?: Date;
  /**
   * Command id, a new one per call by default. Pass a fixed one to keep a repeated or overlapping call from making a
   * second offer: for 10 minutes after the participant accepted an offer, it refuses another with the same id (HTTP
   * 409).
   */
  readonly commandId?: string;
}

export interface AcceptTransferOfferParams {
  /** Ledger client for submitting commands. */
  readonly ledgerClient: LedgerJsonApiClient;
  /** Transfer offer contract ID to accept. */
  readonly transferOfferContractId: string;
  /** Party ID accepting the offer. */
  readonly acceptingPartyId: string;
}

/**
 * Creates a transfer offer using WalletAppInstall_CreateTransferOffer
 *
 * @param params - Parameters for creating the transfer offer
 * @returns Promise resolving to the transfer offer contract ID
 */
export async function createTransferOffer(params: CreateTransferOfferParams): Promise<string> {
  const { ledgerClient, receiverPartyId, amount, description, expiresAt, commandId } = params;

  // Get template IDs and contract IDs from the client's network
  const network = ledgerClient.getNetwork();
  const walletAppInstallCid = EnvLoader.getInstance().getValidatorWalletAppInstallContractId(network);

  const validatorParty = ledgerClient.getPartyId();
  const trackingId = `transfer-offer-${Date.now()}`;
  const defaultExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

  const transferOfferCid = await ledgerClient.submitAndWaitForTransaction({
    commands: [
      {
        ExerciseCommand: {
          templateId: '#splice-wallet:Splice.Wallet.Install:WalletAppInstall',
          contractId: walletAppInstallCid,
          choice: 'WalletAppInstall_CreateTransferOffer',
          choiceArgument: {
            receiver: receiverPartyId,
            amount: { amount, unit: 'AmuletUnit' },
            description,
            expiresAt: (expiresAt ?? defaultExpiresAt).toISOString(),
            trackingId,
          },
        },
      },
    ],
    commandId: commandId ?? `transfer-offer-${Date.now()}`,
    ...(commandId !== undefined
      ? { deduplicationPeriod: deduplicationPeriodFromMs(FIXED_COMMAND_ID_DEDUPLICATION_MS) }
      : {}),
    actAs: [validatorParty],
  });

  const createdEvents = extractEventsFromTransaction(transferOfferCid).created;
  const createdEvent = createdEvents.find((event): boolean => hasTemplateName(event.templateId, 'TransferOffer'));
  if (!createdEvent) {
    throw new OperationError(`Failed to create TransferOffer contract`, OperationErrorCode.TRANSACTION_FAILED, {
      createdTemplateIds: createdEvents.map((event) => event.templateId),
      receiverPartyId,
      amount,
    });
  }

  return createdEvent.contractId;
}

/**
 * Accepts a transfer offer using TransferOffer_Accept
 *
 * @param params - Parameters for accepting the transfer offer
 * @returns Promise resolving when the offer is accepted
 */
export async function acceptTransferOffer(
  params: AcceptTransferOfferParams
): Promise<SubmitAndWaitForTransactionResponse> {
  const { ledgerClient, transferOfferContractId, acceptingPartyId } = params;

  return ledgerClient.submitAndWaitForTransaction({
    commands: [
      {
        ExerciseCommand: {
          templateId: '#splice-wallet:Splice.Wallet.TransferOffer:TransferOffer',
          contractId: transferOfferContractId,
          choice: 'TransferOffer_Accept',
          choiceArgument: {},
        },
      },
    ],
    commandId: `accept-transfer-${Date.now()}`,
    actAs: [acceptingPartyId],
  });
}
