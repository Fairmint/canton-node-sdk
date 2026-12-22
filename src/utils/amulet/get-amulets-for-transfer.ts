import { type LedgerJsonApiClient } from '../../clients/ledger-json-api';
import { extractString, isNumber, isRecord, isString } from '../../core/utils';
import { isJsActiveContractItem } from '../contracts';

export interface AmuletForTransfer {
  readonly contractId: string;
  readonly templateId: string;
  readonly effectiveAmount: string;
  readonly owner: string;
}

export type TransferInputForTransfer =
  | {
      readonly tag: 'InputAmulet';
      readonly contractId: string;
      readonly templateId: string;
      readonly effectiveAmount: string;
      readonly owner: string;
    }
  | {
      readonly tag: 'InputAppRewardCoupon';
      readonly contractId: string;
      readonly templateId: string;
      readonly effectiveAmount: string;
      readonly beneficiary: string;
    }
  | {
      readonly tag: 'InputValidatorRewardCoupon';
      readonly contractId: string;
      readonly templateId: string;
      readonly effectiveAmount: string;
      readonly beneficiary: string;
    };

export interface GetAmuletsForTransferParams {
  readonly jsonApiClient: LedgerJsonApiClient;
  /** Party IDs to read as (first one is used as sender). */
  readonly readAs?: readonly string[];
  /** Also return reward coupons (AppRewardCoupon, ValidatorRewardCoupon), not only Amulets. Default false. */
  readonly includeAllTransferInputs?: boolean;
}

interface ContractData {
  contractId: string;
  templateId: string;
  payload: Record<string, unknown>;
}

function extractNumericValue(value: unknown): string | number | undefined {
  if (isString(value) || isNumber(value)) return value;
  return undefined;
}

function extractAmount(payload: Record<string, unknown>, templateId: string): string {
  if (templateId.includes('AppRewardCoupon') || templateId.includes('ValidatorRewardCoupon')) {
    const amount = extractNumericValue(payload['amount']);
    return amount !== undefined ? String(amount) : '0';
  }

  // An Amulet's amount is nested: `{ initialAmount }`.
  const amountObj = payload['amount'];
  if (!isRecord(amountObj)) {
    return '0';
  }
  const initialAmount = extractNumericValue(amountObj['initialAmount']);
  return initialAmount !== undefined ? String(initialAmount) : '0';
}

function extractOwner(payload: Record<string, unknown>, templateId: string): string {
  if (templateId.includes('AppRewardCoupon') || templateId.includes('ValidatorRewardCoupon')) {
    // A coupon's beneficiary is optional.
    return extractString(payload['beneficiary']) ?? extractString(payload['provider']) ?? '';
  }

  return extractString(payload['owner']) ?? '';
}

/**
 * Gets unlocked Amulet contracts owned by the sender (`readAs[0]`), plus reward coupons when enabled, sorted
 * largest-first so greedy transfers consume the highest denominations first.
 *
 * @example
 *   ```ts
 *   const inputs = await getAmuletsForTransfer({
 *     jsonApiClient,
 *     readAs: [senderPartyId],
 *   });
 *   ```;
 */
export async function getAmuletsForTransfer(params: GetAmuletsForTransferParams): Promise<AmuletForTransfer[]> {
  const { jsonApiClient, readAs, includeAllTransferInputs } = params;

  if (!readAs?.[0]) {
    return [];
  }
  const senderParty = readAs[0];

  const templateIds = includeAllTransferInputs
    ? [
        '#splice-amulet:Splice.Amulet:Amulet',
        '#splice-amulet:Splice.Amulet:AppRewardCoupon',
        '#splice-amulet:Splice.Amulet:ValidatorRewardCoupon',
      ]
    : ['#splice-amulet:Splice.Amulet:Amulet'];

  const activeContracts = await jsonApiClient.getActiveContracts({
    parties: [senderParty],
    templateIds,
  });

  const allContracts: ContractData[] = [];
  const contractsArr = Array.isArray(activeContracts) ? activeContracts : [];

  for (const ctr of contractsArr) {
    if (!isJsActiveContractItem(ctr)) {
      continue;
    }

    const { createdEvent } = ctr.contractEntry.JsActiveContract;
    const { templateId, contractId, createArgument: payload } = createdEvent;

    const isUnlockedAmulet = templateId.includes('Splice.Amulet:Amulet') && !templateId.includes('LockedAmulet');
    const isAppRewardCoupon = templateId.includes('AppRewardCoupon');
    const isValidatorRewardCoupon = templateId.includes('ValidatorRewardCoupon');

    if (!isUnlockedAmulet && !isAppRewardCoupon && !isValidatorRewardCoupon) {
      continue;
    }

    allContracts.push({ contractId, templateId, payload });
  }

  const partyContracts = allContracts.filter((c) => {
    const owner = extractOwner(c.payload, c.templateId);
    const amount = parseFloat(extractAmount(c.payload, c.templateId));
    return amount > 0 && owner === senderParty;
  });

  if (partyContracts.length === 0) {
    return [];
  }

  partyContracts.sort((a, b) => {
    const amountA = parseFloat(extractAmount(a.payload, a.templateId));
    const amountB = parseFloat(extractAmount(b.payload, b.templateId));
    return amountB - amountA;
  });

  return partyContracts.map((c) => ({
    contractId: c.contractId,
    templateId: c.templateId,
    effectiveAmount: extractAmount(c.payload, c.templateId),
    owner: extractOwner(c.payload, c.templateId),
  }));
}
