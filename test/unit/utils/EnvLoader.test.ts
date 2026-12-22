import { EnvLoader } from '../../../src/core/config/EnvLoader';

describe('EnvLoader', () => {
  beforeEach(() => {
    EnvLoader.resetInstance();

    delete process.env['CANTON_WALLET_TEMPLATE_ID_MAINNET'];
    delete process.env['CANTON_PREAPPROVAL_TEMPLATE_ID_MAINNET'];
    delete process.env['CANTON_AMULET_RULES_CONTRACT_ID_MAINNET'];
    delete process.env['CANTON_VALIDATOR_WALLET_APP_INSTALL_CONTRACT_ID_MAINNET'];
    delete process.env['CANTON_WALLET_TEMPLATE_ID_DEVNET'];
    delete process.env['CANTON_PREAPPROVAL_TEMPLATE_ID_DEVNET'];
    delete process.env['CANTON_AMULET_RULES_CONTRACT_ID_DEVNET'];
    delete process.env['CANTON_VALIDATOR_WALLET_APP_INSTALL_CONTRACT_ID_DEVNET'];
    delete process.env['CANTON_CURRENT_NETWORK'];
  });

  describe.each([
    {
      variable: 'CANTON_AMULET_RULES_CONTRACT_ID',
      read: (loader: EnvLoader): string => loader.getAmuletRulesContractId(),
    },
    {
      variable: 'CANTON_VALIDATOR_WALLET_APP_INSTALL_CONTRACT_ID',
      read: (loader: EnvLoader): string => loader.getValidatorWalletAppInstallContractId(),
    },
  ])('$variable', ({ variable, read }) => {
    it('reads the variable of the current network', () => {
      process.env[`${variable}_MAINNET`] = 'mainnet-contract';
      process.env[`${variable}_DEVNET`] = 'devnet-contract';
      for (const network of ['mainnet', 'devnet']) {
        EnvLoader.resetInstance();
        process.env['CANTON_CURRENT_NETWORK'] = network;
        expect(read(EnvLoader.getInstance())).toBe(`${network}-contract`);
      }
    });

    it('throws naming the variable when it is missing', () => {
      process.env['CANTON_CURRENT_NETWORK'] = 'mainnet';
      expect(() => read(EnvLoader.getInstance())).toThrow(`Missing required environment variable: ${variable}_MAINNET`);
    });
  });

  describe('getConfigSummary includes template and contract IDs', () => {
    it('should include template and contract IDs in config summary', () => {
      process.env['CANTON_CURRENT_NETWORK'] = 'mainnet';
      process.env['CANTON_CURRENT_PROVIDER'] = '5n';
      process.env['CANTON_WALLET_TEMPLATE_ID_MAINNET'] = 'test-wallet-template';
      process.env['CANTON_PREAPPROVAL_TEMPLATE_ID_MAINNET'] = 'test-preapproval-template';
      process.env['CANTON_AMULET_RULES_CONTRACT_ID_MAINNET'] = 'test-amulet-rules-contract';
      process.env['CANTON_VALIDATOR_WALLET_APP_INSTALL_CONTRACT_ID_MAINNET'] =
        'test-validator-wallet-app-install-contract';
      process.env['CANTON_MAINNET_5N_VALIDATOR_API_URI'] = 'https://validator.example';
      process.env['CANTON_MAINNET_5N_VALIDATOR_API_CLIENT_ID'] = 'validator-client';
      process.env['CANTON_MAINNET_5N_AUTH_URL'] = 'https://auth.example';

      const summary = EnvLoader.getConfigSummary('VALIDATOR_API');

      expect(summary.envVars['CANTON_WALLET_TEMPLATE_ID_MAINNET']).toBe('test-wallet-template');
      expect(summary.envVars['CANTON_PREAPPROVAL_TEMPLATE_ID_MAINNET']).toBe('test-preapproval-template');
      expect(summary.envVars['CANTON_AMULET_RULES_CONTRACT_ID_MAINNET']).toBe('test-amulet-rules-contract');
      expect(summary.envVars['CANTON_VALIDATOR_WALLET_APP_INSTALL_CONTRACT_ID_MAINNET']).toBe(
        'test-validator-wallet-app-install-contract'
      );
      expect(summary.missingVars).toHaveLength(0);
    });

    it('should detect missing template and contract IDs', () => {
      process.env['CANTON_CURRENT_NETWORK'] = 'mainnet';

      const summary = EnvLoader.getConfigSummary('VALIDATOR_API');

      expect(summary.missingVars).toContain('CANTON_WALLET_TEMPLATE_ID_MAINNET');
      expect(summary.missingVars).toContain('CANTON_PREAPPROVAL_TEMPLATE_ID_MAINNET');
      expect(summary.missingVars).toContain('CANTON_AMULET_RULES_CONTRACT_ID_MAINNET');
      expect(summary.missingVars).toContain('CANTON_VALIDATOR_WALLET_APP_INSTALL_CONTRACT_ID_MAINNET');
    });
  });
});
