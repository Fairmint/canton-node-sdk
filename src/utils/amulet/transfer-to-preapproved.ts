import { type LedgerJsonApiClient } from '../../clients/ledger-json-api';
import {
  type SubmitAndWaitForTransactionParams,
  type SubmitAndWaitForTransactionResponse,
} from '../../clients/ledger-json-api/operations/v2/commands/submit-and-wait-for-transaction';
import { type DisclosedContract, type ExerciseCommand } from '../../clients/ledger-json-api/schemas/api/commands';
import { type ValidatorApiClient } from '../../clients/validator-api';
import { OperationError, OperationErrorCode, ValidationError } from '../../core/errors';
import { getCurrentMiningRoundContext } from '../mining/mining-rounds';
import { getAmuletsForTransfer } from './get-amulets-for-transfer';

export interface TransferRequest {
  readonly recipientPartyId: string;
  readonly amount: string;
  readonly description?: string;
}

export interface TransferToPreapprovedParams {
  readonly senderPartyId: string;
  readonly transfers: readonly TransferRequest[];
}

export interface TransferToPreapprovedResult {
  readonly transferResults: ReadonlyArray<{
    readonly recipientPartyId: string;
    /** Contract ID of the TransferPreapproval contract used. */
    readonly contractId: string;
    readonly domainId: string;
    readonly transferResult: SubmitAndWaitForTransactionResponse;
  }>;
}

/**
 * Transfers coins to parties that have a transfer preapproval, one transaction per transfer.
 *
 * @example
 *   ```typescript
 *   const result = await transferToPreapproved(ledgerClient, validatorClient, {
 *     senderPartyId: 'sender-party-id',
 *     transfers: [{ recipientPartyId: 'recipient-1', amount: '100', description: 'Payment for services' }],
 *   });
 *   ```;
 */
export async function transferToPreapproved(
  ledgerClient: LedgerJsonApiClient,
  validatorClient: ValidatorApiClient,
  params: TransferToPreapprovedParams
): Promise<TransferToPreapprovedResult> {
  if (params.transfers.length === 0) {
    throw new ValidationError('At least one transfer must be provided', { transfersCount: 0 });
  }

  const [amuletRules, miningRoundContext] = await Promise.all([
    validatorClient.getAmuletRules(),
    getCurrentMiningRoundContext(validatorClient),
  ]);

  const { openMiningRound: openMiningRoundContractId } = miningRoundContext;

  const amulets = await getAmuletsForTransfer({
    jsonApiClient: ledgerClient,
    readAs: [params.senderPartyId],
  });

  if (amulets.length === 0) {
    throw new OperationError(
      `No unlocked amulets found for sender party ${params.senderPartyId}`,
      OperationErrorCode.INSUFFICIENT_FUNDS,
      { partyId: params.senderPartyId }
    );
  }

  const inputs = amulets.map((amulet) => ({
    tag: 'InputAmulet' as const,
    value: amulet.contractId,
  }));

  type TransferResultItem = TransferToPreapprovedResult['transferResults'][number];
  const transferResults: TransferResultItem[] = [];

  const disclosedContracts: DisclosedContract[] = [
    {
      contractId: amuletRules.amulet_rules.contract.contract_id,
      templateId: amuletRules.amulet_rules.contract.template_id,
      createdEventBlob: amuletRules.amulet_rules.contract.created_event_blob,
      synchronizerId: amuletRules.amulet_rules.domain_id,
    },
    {
      contractId: miningRoundContext.openMiningRoundContract.contractId,
      templateId: miningRoundContext.openMiningRoundContract.templateId,
      createdEventBlob: miningRoundContext.openMiningRoundContract.createdEventBlob,
      synchronizerId: miningRoundContext.openMiningRoundContract.synchronizerId,
    },
  ];

  for (const transfer of params.transfers) {
    const transferPreapprovalResponse = await validatorClient.lookupTransferPreapprovalByParty({
      partyId: transfer.recipientPartyId,
    });

    const { transfer_preapproval } = transferPreapprovalResponse;

    const transferPreapprovalContract = transfer_preapproval.contract;
    const transferPreapprovalContractId = transferPreapprovalContract.contract_id;

    if (!transfer_preapproval.domain_id) {
      throw new OperationError(
        `No domain ID found for transfer preapproval for party ${transfer.recipientPartyId}`,
        OperationErrorCode.MISSING_DOMAIN_ID,
        { partyId: transfer.recipientPartyId, contractId: transferPreapprovalContractId }
      );
    }

    const featuredAppRight = await validatorClient.lookupFeaturedAppRight({
      partyId: transfer.recipientPartyId,
    });

    if (!featuredAppRight.featured_app_right?.contract_id) {
      throw new OperationError(
        `No featured app right found for party ${transfer.recipientPartyId}`,
        OperationErrorCode.MISSING_CONTRACT,
        { partyId: transfer.recipientPartyId, contractType: 'FeaturedAppRight' }
      );
    }

    const featuredAppRightContractId = featuredAppRight.featured_app_right.contract_id;

    const transferDisclosedContracts: DisclosedContract[] = [
      ...disclosedContracts,
      {
        contractId: featuredAppRight.featured_app_right.contract_id,
        templateId: featuredAppRight.featured_app_right.template_id,
        createdEventBlob: featuredAppRight.featured_app_right.created_event_blob,
        synchronizerId: amuletRules.amulet_rules.domain_id,
      },
      {
        contractId: transferPreapprovalContractId,
        templateId: transferPreapprovalContract.template_id,
        createdEventBlob: transferPreapprovalContract.created_event_blob,
        synchronizerId: transferPreapprovalResponse.transfer_preapproval.domain_id,
      },
    ];

    const transferCommand: ExerciseCommand = {
      ExerciseCommand: {
        templateId: '#splice-amulet:Splice.AmuletRules:TransferPreapproval',
        contractId: transferPreapprovalContractId,
        choice: 'TransferPreapproval_Send',
        choiceArgument: {
          context: {
            amuletRules: amuletRules.amulet_rules.contract.contract_id,
            context: {
              openMiningRound: openMiningRoundContractId,
              issuingMiningRounds: [],
              validatorRights: [],
              featuredAppRight: featuredAppRightContractId,
            },
          },
          inputs,
          amount: transfer.amount,
          sender: params.senderPartyId,
          description: transfer.description ?? null,
        },
      },
    };

    if (!amuletRules.amulet_rules.domain_id) {
      throw new OperationError('Amulet rules domain ID is required', OperationErrorCode.MISSING_DOMAIN_ID, {
        contractId: amuletRules.amulet_rules.contract.contract_id,
      });
    }

    const submitParams: SubmitAndWaitForTransactionParams = {
      commands: [transferCommand],
      commandId: `transfer-preapproved-${transfer.recipientPartyId}-${Date.now()}`,
      actAs: [params.senderPartyId],
      disclosedContracts: transferDisclosedContracts,
    };

    const result = await ledgerClient.submitAndWaitForTransaction(submitParams);

    transferResults.push({
      recipientPartyId: transfer.recipientPartyId,
      contractId: transferPreapprovalContractId,
      domainId: amuletRules.amulet_rules.domain_id,
      transferResult: result,
    });
  }

  return { transferResults };
}
