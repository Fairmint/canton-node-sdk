import { createHash } from 'node:crypto';
import { type LedgerJsonApiClient } from '../../clients/ledger-json-api';
import { type ValidatorApiClient } from '../../clients/validator-api';
import { ContractId, PartyId } from '../../core/branded-types';
import { OperationError, OperationErrorCode, ValidationError } from '../../core/errors';
import { waitForCondition } from '../../core/utils/polling';
import { CANTON_TRANSFER_OFFER_TEMPLATE_ID } from '../amulet/external-party-transfer-offer';
import { getAmuletsForTransfer } from '../amulet/get-amulets-for-transfer';
import { acceptTransferOffer, createTransferOffer } from '../amulet/offers';
import { preApproveTransfers } from '../amulet/pre-approve-transfers';
import { getActiveContractsByTemplate, type ActiveContract } from '../ledger';
import { hasTemplateName } from '../parsers';

export interface CreatePartyOptions {
  /** Ledger JSON API client instance. */
  readonly ledgerClient: LedgerJsonApiClient;
  /** Validator API client instance. */
  readonly validatorClient: ValidatorApiClient;
  /** Party name to use for creation. This becomes the prefix on the party ID. */
  readonly partyName: string;
  /** Amount to fund the party with. Must be > 0 in order to create a preapproval contract. */
  readonly amount: string;
}

export interface PartyCreationResult {
  /** Party ID from the Validator API. */
  readonly partyId: PartyId;
  /** Preapproval contract ID for transfers. */
  readonly preapprovalContractId?: ContractId;
}

const FUNDING_TEMPLATE_IDS = [
  '#splice-amulet:Splice.AmuletRules:TransferPreapproval',
  '#splice-amulet:Splice.Amulet:Amulet',
  '#splice-wallet:Splice.Wallet.TransferOffer:AcceptedTransferOffer',
  CANTON_TRANSFER_OFFER_TEMPLATE_ID,
];

/** How far an earlier call got with funding the party. */
type FundingProgress =
  | { readonly stage: 'preapproved'; readonly preapprovalContractId: string }
  /** The party holds amulets, or an accepted offer that turns into amulets without another step from here. */
  | { readonly stage: 'funded' }
  | { readonly stage: 'offered'; readonly transferOfferContractId: string }
  | { readonly stage: 'none' };

/**
 * Reads the preapproval, holdings and offers in one snapshot, so an offer that completes meanwhile cannot be missed
 * both as an offer and as a holding.
 */
async function readFundingProgress(
  ledgerClient: LedgerJsonApiClient,
  partyId: string,
  description: string
): Promise<FundingProgress> {
  let contracts: ActiveContract[];
  try {
    contracts = await getActiveContractsByTemplate(ledgerClient, {
      parties: [partyId],
      templateIds: FUNDING_TEMPLATE_IDS,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const failure = new OperationError(
      `Not sending the welcome transfer to ${partyId}: checking whether the party was already funded failed ` +
        `(the ledger user needs CanReadAs or CanActAs for the party): ${reason}`,
      OperationErrorCode.PARTY_CREATION_FAILED,
      { partyId, reason }
    );
    throw Object.assign(failure, { cause: error });
  }

  const ofTemplate = (name: string, partyField: string): ActiveContract[] =>
    contracts.filter(
      ({ templateId, createArgument }) => hasTemplateName(templateId, name) && createArgument[partyField] === partyId
    );

  // An expired contract stays on the ledger until somebody archives it, but can no longer be used.
  const isUsable = ({ createArgument }: ActiveContract): boolean =>
    !(Date.parse(String(createArgument['expiresAt'])) <= Date.now());
  // Anyone can make an offer with any description; only one that the party sending the welcome transfer made counts,
  // whatever amount the earlier call offered.
  const sender = ledgerClient.getPartyId();
  const isOurs = ({ createArgument }: ActiveContract): boolean => createArgument['sender'] === sender;

  const preapprovals = ofTemplate('TransferPreapproval', 'receiver');
  const preapproval = preapprovals.find(isUsable);
  if (preapproval) return { stage: 'preapproved', preapprovalContractId: preapproval.contractId };
  if (
    // Even an expired preapproval shows that the welcome transfer arrived.
    preapprovals.length > 0 ||
    ofTemplate('Amulet', 'owner').length > 0 ||
    ofTemplate('AcceptedTransferOffer', 'receiver').some((offer) => isOurs(offer) && isUsable(offer))
  ) {
    return { stage: 'funded' };
  }

  const offer = ofTemplate('TransferOffer', 'receiver').find(
    (contract) => isOurs(contract) && isUsable(contract) && contract.createArgument['description'] === description
  );
  return offer ? { stage: 'offered', transferOfferContractId: offer.contractId } : { stage: 'none' };
}

/**
 * Creates a party, optionally funds the wallet and if funded it then creates a preapproval contract for the party.
 *
 * A call that failed part way can be repeated with the same `partyName`: it continues from the party's existing
 * transfer preapproval, holdings or welcome offer instead of sending the welcome transfer again. A party that already
 * holds amulets from anywhere is therefore not funded.
 *
 * The participant refuses a second welcome offer for the same party within 10 minutes of the first (`ApiError`, HTTP
 * 409). That stops an overlapping call, or a retry that read the ledger before the first offer was committed, from
 * sending twice: repeat the call and it continues from that offer. The participant checks this per ledger user, so use
 * the same one for every call. A party that spent its whole welcome transfer before it had a preapproval looks unfunded
 * and is funded again.
 *
 * @example
 *   Fund onboarding wallet + pre-approve transfers for downstream transfers:
 *   ```ts
 *   const { partyId, preapprovalContractId } = await createParty({
 *   ledgerClient: canton.ledger,
 *   validatorClient: canton.validator,
 *   partyName: 'alice',
 *   amount: '100',
 *   });
 *   ```
 *
 * @example
 *   Bare identity without sponsoring transfers (`amount` `'0'`):
 *   ```ts
 *   await createParty({ ledgerClient, validatorClient, partyName: 'bob', amount: '0' });
 *   ```
 *
 * @param options - Ledger + validator clients, human-readable party prefix, optional funded wallet (`amount` > 0)
 * @returns `partyId` plus optional `preapprovalContractId` when transfers succeed past onboarding funding.
 * @throws ValidationError when `amount` is not a valid non-negative number string.
 * @throws OperationError (`PARTY_CREATION_FAILED`) when the party's contracts cannot be read; nothing is sent then. Its
 *   `cause` is the original error.
 */
export async function createParty(options: CreatePartyOptions): Promise<PartyCreationResult> {
  // Use provided clients directly
  const { ledgerClient, validatorClient } = options;

  const amountNum = parseFloat(options.amount);
  if (isNaN(amountNum) || amountNum < 0) {
    throw new ValidationError(`Invalid amount: "${options.amount}". Amount must be a valid non-negative number.`, {
      amount: options.amount,
      partyName: options.partyName,
    });
  }

  // Create user via Validator API
  const userStatus = await validatorClient.createUser({ name: options.partyName });
  const partyId = PartyId(userStatus.party_id);

  // Skip funding if amount is 0
  if (amountNum === 0) {
    return { partyId };
  }

  const description = `Welcome transfer for ${options.partyName}`;
  const progress = await readFundingProgress(ledgerClient, partyId, description);
  if (progress.stage === 'preapproved') {
    return { partyId, preapprovalContractId: ContractId(progress.preapprovalContractId) };
  }

  if (progress.stage !== 'funded') {
    const transferOfferContractId =
      progress.stage === 'offered'
        ? progress.transferOfferContractId
        : await createTransferOffer({
            ledgerClient,
            receiverPartyId: partyId,
            amount: options.amount,
            description,
            // The party id can fill a command id's 255 characters on its own, so it is hashed.
            commandId: `welcome-transfer-${createHash('sha256').update(partyId).digest('hex')}`,
          });

    await acceptTransferOffer({
      ledgerClient,
      transferOfferContractId,
      acceptingPartyId: partyId,
    });
  }

  // Poll until amulets are available (transfer has settled)
  await waitForCondition(
    async () => {
      const amulets = await getAmuletsForTransfer({
        jsonApiClient: ledgerClient,
        readAs: [partyId],
      });
      return amulets.length > 0 ? amulets : null;
    },
    {
      timeout: 60000,
      interval: 2000,
      timeoutMessage: `Timeout waiting for transfer to settle for party ${partyId}`,
    }
  );

  // Create transfer preapproval
  const preapprovalResult = await preApproveTransfers(ledgerClient, validatorClient, {
    receiverPartyId: partyId,
  });

  return {
    partyId,
    preapprovalContractId: ContractId(preapprovalResult.contractId),
  };
}
