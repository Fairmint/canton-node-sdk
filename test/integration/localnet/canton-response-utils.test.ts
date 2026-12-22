import { normalizeCantonContractItem } from '../../../src/utils/canton-response-utils';
import { getClient as getLedgerClient } from './ledger-api/setup';
import {
  ensureValidatorUserOnboarded,
  getClient as getValidatorClient,
  VALIDATOR_ONBOARDING_HOOK_TIMEOUT_MS,
} from './validator-api/setup';

const WALLET_APP_INSTALL_TEMPLATE_SUFFIX = 'Splice.Wallet.Install:WalletAppInstall';

describe('Canton response helpers / LocalNet', (): void => {
  beforeAll(ensureValidatorUserOnboarded, VALIDATOR_ONBOARDING_HOOK_TIMEOUT_MS);

  test('normalizes a live active-contract item from the ledger API', async (): Promise<void> => {
    const ledgerClient = getLedgerClient();
    const validatorClient = getValidatorClient();
    const userStatus = await validatorClient.getUserStatus();
    const partyId = userStatus.party_id;
    if (!partyId) {
      throw new Error('getUserStatus returned empty party_id');
    }

    const activeContracts = await ledgerClient.getActiveContracts({
      parties: [partyId],
      templateIds: [`#splice-wallet:${WALLET_APP_INSTALL_TEMPLATE_SUFFIX}`],
      includeCreatedEventBlob: true,
    });
    const activeContract = activeContracts[0];
    if (!activeContract) {
      throw new Error(`Could not find ${WALLET_APP_INSTALL_TEMPLATE_SUFFIX} for ${partyId}`);
    }

    const normalized = normalizeCantonContractItem(activeContract);

    expect(normalized.contractId).toMatch(/\S/);
    expect(normalized.templateId).toContain(WALLET_APP_INSTALL_TEMPLATE_SUFFIX);
    expect(normalized.createArgument).toEqual(expect.any(Object));
    expect(normalized.createdEventBlob).toMatch(/\S/);
  });
});
