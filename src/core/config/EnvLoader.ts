import { config } from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';
import { ConfigurationError } from '../errors';
import {
  type ApiConfig,
  type ApiType,
  type AuthConfig,
  type ClientConfig,
  type NetworkType,
  type ProviderType,
} from '../types';

const currentEnvPath = '.env';
const parentEnvPath = path.join('..', '.env');

// The current directory's .env wins; the parent's is only a fallback.
let result = config({ path: currentEnvPath });

if (result.error && fs.existsSync(parentEnvPath)) {
  result = config({ path: parentEnvPath });
}

export interface EnvLoaderOptions {
  currentNetwork?: NetworkType;
  currentProvider?: ProviderType;
}

/** Singleton that reads client configuration from environment variables. */
export class EnvLoader {
  private static instance: EnvLoader | undefined;
  private readonly env: Record<string, string | undefined>;
  private options: EnvLoaderOptions;

  private constructor(options: EnvLoaderOptions = {}) {
    this.env = process.env;
    this.options = options;
  }

  public static getInstance(options: EnvLoaderOptions = {}): EnvLoader {
    if (!EnvLoader.instance) {
      EnvLoader.instance = new EnvLoader(options);
    } else if (options.currentNetwork || options.currentProvider) {
      EnvLoader.instance.options = { ...EnvLoader.instance.options, ...options };
    }
    return EnvLoader.instance;
  }

  public static resetInstance(): void {
    EnvLoader.instance = undefined;
  }

  /**
   * Configuration for one API type from environment variables. `options` overrides the network and provider read from
   * the environment; on localnet the provider defaults to `app-provider`.
   */
  public static getConfig(
    apiType: ApiType,
    options?: { network?: NetworkType; provider?: ProviderType }
  ): ClientConfig {
    const envLoader = EnvLoader.getInstance();

    const network = options?.network ?? envLoader.getCurrentNetwork();

    let provider = options?.provider;
    if (!provider) {
      if (network === 'localnet') {
        provider = 'app-provider';
      } else {
        provider = envLoader.getCurrentProvider();
      }
    }

    if (!provider) {
      throw new ConfigurationError(
        `Provider is required for ${apiType}. Either specify it in options or set CANTON_CURRENT_PROVIDER in environment.`
      );
    }
    const authUrl = envLoader.getAuthUrl(network, provider);

    const apiConfig = envLoader.loadApiConfig(apiType, network, provider);
    if (!apiConfig) {
      const providerStr = provider ? provider.toUpperCase() : 'PROVIDER';
      throw new ConfigurationError(
        `Missing required environment variables for ${apiType}. ` +
          `Required: CANTON_${network.toUpperCase()}_${providerStr}_${apiType.toUpperCase()}_URI, ` +
          `CANTON_${network.toUpperCase()}_${providerStr}_${apiType.toUpperCase()}_CLIENT_ID, ` +
          `and either CLIENT_SECRET (for client_credentials) or USERNAME/PASSWORD (for password grant)`
      );
    }

    const clientConfig: ClientConfig = {
      network,
      apis: {
        [apiType]: apiConfig,
      },
    };

    clientConfig.provider = provider;
    clientConfig.authUrl = authUrl;

    return clientConfig;
  }

  /** Summary of the environment variables behind a configuration, for debugging. */
  public static getConfigSummary(
    apiType: ApiType,
    options?: { network?: NetworkType; provider?: ProviderType }
  ): {
    network: NetworkType;
    provider?: ProviderType;
    envVars: Record<string, string | undefined>;
    missingVars: string[];
  } {
    const envLoader = EnvLoader.getInstance();
    const network = options?.network ?? envLoader.getCurrentNetwork();

    // Same provider defaults as getConfig.
    let provider = options?.provider;
    if (!provider) {
      if (network === 'localnet') {
        provider = 'app-provider';
      } else {
        provider = envLoader.getCurrentProvider();
      }
    }

    const envVars: Record<string, string | undefined> = {};
    const missingVars: string[] = [];

    if (provider) {
      const upperNetwork = network.toUpperCase();
      const upperProvider = provider.toUpperCase();
      const baseKey = `CANTON_${upperNetwork}_${upperProvider}`;

      envVars[`${baseKey}_${apiType.toUpperCase()}_URI`] = envLoader.env[`${baseKey}_${apiType.toUpperCase()}_URI`];
      envVars[`${baseKey}_${apiType.toUpperCase()}_CLIENT_ID`] =
        envLoader.env[`${baseKey}_${apiType.toUpperCase()}_CLIENT_ID`];
      envVars[`${baseKey}_${apiType.toUpperCase()}_CLIENT_SECRET`] =
        envLoader.env[`${baseKey}_${apiType.toUpperCase()}_CLIENT_SECRET`];
      envVars[`${baseKey}_${apiType.toUpperCase()}_USERNAME`] =
        envLoader.env[`${baseKey}_${apiType.toUpperCase()}_USERNAME`];
      envVars[`${baseKey}_${apiType.toUpperCase()}_PASSWORD`] =
        envLoader.env[`${baseKey}_${apiType.toUpperCase()}_PASSWORD`];

      envVars[`${baseKey}_AUTH_URL`] = envLoader.env[`${baseKey}_AUTH_URL`];
      envVars[`${baseKey}_PARTY_ID`] = envLoader.env[`${baseKey}_PARTY_ID`];
      envVars[`${baseKey}_USER_ID`] = envLoader.env[`${baseKey}_USER_ID`];

      if (!envVars[`${baseKey}_${apiType.toUpperCase()}_URI`]) {
        missingVars.push(`${baseKey}_${apiType.toUpperCase()}_URI`);
      }
      if (!envVars[`${baseKey}_${apiType.toUpperCase()}_CLIENT_ID`]) {
        missingVars.push(`${baseKey}_${apiType.toUpperCase()}_CLIENT_ID`);
      }
      if (!envVars[`${baseKey}_AUTH_URL`]) {
        missingVars.push(`${baseKey}_AUTH_URL`);
      }
    }

    const walletTemplateKey = `CANTON_WALLET_TEMPLATE_ID_${network.toUpperCase()}`;
    const preapprovalTemplateKey = `CANTON_PREAPPROVAL_TEMPLATE_ID_${network.toUpperCase()}`;
    const amuletRulesContractKey = `CANTON_AMULET_RULES_CONTRACT_ID_${network.toUpperCase()}`;
    const validatorWalletAppInstallContractKey = `CANTON_VALIDATOR_WALLET_APP_INSTALL_CONTRACT_ID_${network.toUpperCase()}`;

    envVars[walletTemplateKey] = envLoader.env[walletTemplateKey];
    envVars[preapprovalTemplateKey] = envLoader.env[preapprovalTemplateKey];
    envVars[amuletRulesContractKey] = envLoader.env[amuletRulesContractKey];
    envVars[validatorWalletAppInstallContractKey] = envLoader.env[validatorWalletAppInstallContractKey];

    if (!envVars[walletTemplateKey]) {
      missingVars.push(walletTemplateKey);
    }
    if (!envVars[preapprovalTemplateKey]) {
      missingVars.push(preapprovalTemplateKey);
    }
    if (!envVars[amuletRulesContractKey]) {
      missingVars.push(amuletRulesContractKey);
    }
    if (!envVars[validatorWalletAppInstallContractKey]) {
      missingVars.push(validatorWalletAppInstallContractKey);
    }

    return {
      network,
      provider,
      envVars,
      missingVars,
    };
  }

  public getNodeEnv(): 'development' | 'production' | 'test' {
    const value = this.env['NODE_ENV'] ?? 'development';
    if (!['development', 'production', 'test'].includes(value)) {
      throw new ConfigurationError(`Invalid NODE_ENV: ${value}. Must be 'development', 'production', or 'test'`);
    }
    return value as 'development' | 'production' | 'test';
  }

  public getCurrentNetwork(): NetworkType {
    if (this.options.currentNetwork) {
      return this.options.currentNetwork;
    }
    const value = this.env['CANTON_CURRENT_NETWORK']?.toLowerCase();
    if (!value || !['devnet', 'testnet', 'mainnet', 'localnet', 'staging'].includes(value)) {
      throw new ConfigurationError(
        'Missing or invalid CANTON_CURRENT_NETWORK. Must be "devnet", "testnet", "mainnet", "localnet", or "staging"'
      );
    }
    return value as NetworkType;
  }

  public getCurrentProvider(): ProviderType {
    if (this.options.currentProvider) {
      return this.options.currentProvider;
    }
    const value = this.env['CANTON_CURRENT_PROVIDER']?.toLowerCase();
    if (!value) {
      throw new ConfigurationError('Missing or invalid CANTON_CURRENT_PROVIDER');
    }
    return value;
  }

  public getApiUri(apiType: string, network?: NetworkType, provider?: ProviderType): string | undefined {
    const targetNetwork = network ?? this.getCurrentNetwork();

    if (apiType === 'LIGHTHOUSE_API') {
      const envKey = `CANTON_${targetNetwork.toUpperCase()}_${apiType.toUpperCase()}_URI`;
      const uri = this.env[envKey];
      return uri;
    }

    const targetProvider = provider ?? this.getCurrentProvider();
    const envKey = `CANTON_${targetNetwork.toUpperCase()}_${targetProvider.toUpperCase()}_${apiType.toUpperCase()}_URI`;
    const uri = this.env[envKey];

    return uri;
  }

  public getApiClientId(apiType: string, network?: NetworkType, provider?: ProviderType): string | undefined {
    const targetNetwork = network ?? this.getCurrentNetwork();
    const targetProvider = provider ?? this.getCurrentProvider();

    const envKey = `CANTON_${targetNetwork.toUpperCase()}_${targetProvider.toUpperCase()}_${apiType.toUpperCase()}_CLIENT_ID`;
    return this.env[envKey];
  }

  public getApiClientSecret(apiType: string, network?: NetworkType, provider?: ProviderType): string | undefined {
    const targetNetwork = network ?? this.getCurrentNetwork();
    const targetProvider = provider ?? this.getCurrentProvider();

    const envKey = `CANTON_${targetNetwork.toUpperCase()}_${targetProvider.toUpperCase()}_${apiType.toUpperCase()}_CLIENT_SECRET`;
    return this.env[envKey];
  }

  public getApiUsername(apiType: string, network?: NetworkType, provider?: ProviderType): string | undefined {
    const targetNetwork = network ?? this.getCurrentNetwork();
    const targetProvider = provider ?? this.getCurrentProvider();

    const envKey = `CANTON_${targetNetwork.toUpperCase()}_${targetProvider.toUpperCase()}_${apiType.toUpperCase()}_USERNAME`;
    return this.env[envKey];
  }

  public getApiPassword(apiType: string, network?: NetworkType, provider?: ProviderType): string | undefined {
    const targetNetwork = network ?? this.getCurrentNetwork();
    const targetProvider = provider ?? this.getCurrentProvider();

    const envKey = `CANTON_${targetNetwork.toUpperCase()}_${targetProvider.toUpperCase()}_${apiType.toUpperCase()}_PASSWORD`;
    return this.env[envKey];
  }

  public getAuthUrl(network?: NetworkType, provider?: ProviderType): string {
    const targetNetwork = network ?? this.getCurrentNetwork();
    const targetProvider = provider ?? this.getCurrentProvider();

    const envKey = `CANTON_${targetNetwork.toUpperCase()}_${targetProvider.toUpperCase()}_AUTH_URL`;
    const authUrl = this.env[envKey];

    if (!authUrl && targetNetwork === 'localnet') {
      if (targetProvider === 'app-provider') {
        return 'http://localhost:8082/realms/AppProvider/protocol/openid-connect/token';
      }
      if (targetProvider === 'app-user') {
        return 'http://localhost:8082/realms/AppUser/protocol/openid-connect/token';
      }
    }

    if (!authUrl) {
      throw new ConfigurationError(`Missing required environment variable: ${envKey}`);
    }

    return authUrl;
  }

  public getPartyId(network?: NetworkType, provider?: ProviderType): string {
    const targetNetwork = network ?? this.getCurrentNetwork();
    const targetProvider = provider ?? this.getCurrentProvider();

    const envKey = `CANTON_${targetNetwork.toUpperCase()}_${targetProvider.toUpperCase()}_PARTY_ID`;
    const partyId = this.env[envKey];

    if (!partyId) {
      throw new ConfigurationError(`Missing required environment variable: ${envKey}`);
    }

    return partyId;
  }

  public getUserId(network?: NetworkType, provider?: ProviderType): string | undefined {
    const targetNetwork = network ?? this.getCurrentNetwork();
    const targetProvider = provider ?? this.getCurrentProvider();

    const envKey = `CANTON_${targetNetwork.toUpperCase()}_${targetProvider.toUpperCase()}_USER_ID`;
    return this.env[envKey];
  }

  public getDatabaseUrl(network?: NetworkType): string {
    const targetNetwork = network ?? this.getCurrentNetwork();
    const envKey = `CANTON_${targetNetwork.toUpperCase()}_DATABASE_URL`;
    const databaseUrl = this.env[envKey];

    if (!databaseUrl) {
      throw new ConfigurationError(`Missing required environment variable: ${envKey}`);
    }

    return databaseUrl;
  }

  public getManagedParties(network?: NetworkType, provider?: ProviderType): string[] {
    const targetNetwork = network ?? this.getCurrentNetwork();
    const targetProvider = provider ?? this.getCurrentProvider();

    const envKey = `CANTON_${targetNetwork.toUpperCase()}_${targetProvider.toUpperCase()}_MANAGED_PARTIES`;
    const managedParties = this.env[envKey];

    if (!managedParties) {
      return [];
    }

    return managedParties
      .split(',')
      .map((party) => party.trim())
      .filter((party) => party.length > 0);
  }

  public getAmuletRulesContractId(network?: NetworkType): string {
    const targetNetwork = network ?? this.getCurrentNetwork();
    const envKey = `CANTON_AMULET_RULES_CONTRACT_ID_${targetNetwork.toUpperCase()}`;
    const contractId = this.env[envKey];

    if (!contractId) {
      throw new ConfigurationError(`Missing required environment variable: ${envKey}`);
    }

    return contractId;
  }

  public getValidatorWalletAppInstallContractId(network?: NetworkType): string {
    const targetNetwork = network ?? this.getCurrentNetwork();
    const envKey = `CANTON_VALIDATOR_WALLET_APP_INSTALL_CONTRACT_ID_${targetNetwork.toUpperCase()}`;
    const contractId = this.env[envKey];

    if (!contractId) {
      throw new ConfigurationError(`Missing required environment variable: ${envKey}`);
    }

    return contractId;
  }

  /** The standard credentials and URLs of cn-quickstart with OAuth2 enabled. */
  private getLocalnetDefaults(apiType: string, provider: ProviderType): ApiConfig | undefined {
    if (provider !== 'app-provider' && provider !== 'app-user') {
      return undefined;
    }

    const portPrefix = provider === 'app-provider' ? '3' : '2';

    const auth: AuthConfig = {
      grantType: 'client_credentials',
      clientId: `${provider}-validator`,
      clientSecret:
        provider === 'app-provider' ? 'AL8648b9SfdTFImq7FV56Vd0KHifHBuC' : '6m12QyyGl81d9nABWQXMycZdXho6ejEX',
    };

    const apiUrlMap: Record<string, string> = {
      VALIDATOR_API: `http://localhost:${portPrefix}903`,
      LEDGER_JSON_API: `http://localhost:${portPrefix}975`,
      SCAN_API: `http://localhost:4000/api/scan`,
    };

    const apiUrl = apiUrlMap[apiType];
    if (!apiUrl) {
      return undefined;
    }

    return {
      apiUrl,
      auth,
    };
  }

  private loadApiConfig(apiType: string, network: NetworkType, provider?: ProviderType): ApiConfig | undefined {
    if (!provider) {
      return undefined; // Provider must be specified to load this API configuration
    }

    if (network === 'localnet') {
      const apiUrl = this.getApiUri(apiType, network, provider);
      const clientId = this.getApiClientId(apiType, network, provider);

      if (!apiUrl && !clientId) {
        return this.getLocalnetDefaults(apiType, provider);
      }
    }

    const apiUrl = this.getApiUri(apiType, network, provider);
    const clientId = this.getApiClientId(apiType, network, provider);
    const clientSecret = this.getApiClientSecret(apiType, network, provider);
    const username = this.getApiUsername(apiType, network, provider);
    const password = this.getApiPassword(apiType, network, provider);
    const partyId = this.getPartyId(network, provider);
    const userId = this.getUserId(network, provider);

    if (!apiUrl || !clientId) {
      return undefined;
    }

    // clientSecret (client_credentials) takes priority over username/password (password grant).
    let auth: AuthConfig;

    if (clientSecret) {
      auth = {
        grantType: 'client_credentials',
        clientId,
        clientSecret,
      };
    } else if (username && password) {
      auth = {
        grantType: 'password',
        clientId,
        username,
        password,
      };
    } else {
      auth = {
        grantType: 'client_credentials',
        clientId,
      };
    }

    const apiConfig: ApiConfig = {
      apiUrl,
      auth,
    };

    if (partyId) {
      apiConfig.partyId = String(partyId);
    }
    if (userId) {
      apiConfig.userId = String(userId);
    }
    return apiConfig;
  }
}
