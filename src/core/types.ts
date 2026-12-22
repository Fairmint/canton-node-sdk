export const Networks = {
  DEVNET: 'devnet',
  TESTNET: 'testnet',
  STAGING: 'staging',
  MAINNET: 'mainnet',
  LOCALNET: 'localnet',
} as const;

/** Canton network environment. */
export type NetworkType = (typeof Networks)[keyof typeof Networks];

/** Provider identifier (e.g., '5n', 'app-provider'). */
export type ProviderType = string;

export const ApiTypes = {
  LEDGER_JSON_API: 'LEDGER_JSON_API',
  VALIDATOR_API: 'VALIDATOR_API',
  SCAN_API: 'SCAN_API',
} as const;

export type ApiType = (typeof ApiTypes)[keyof typeof ApiTypes];

export const GrantTypes = {
  CLIENT_CREDENTIALS: 'client_credentials',
  PASSWORD: 'password',
} as const;

export type GrantType = (typeof GrantTypes)[keyof typeof GrantTypes];

/** Shared OAuth2 fields present in all auth configs. */
interface AuthConfigBase {
  readonly clientId: string;
  readonly audience?: string;
  readonly scope?: string;
  /** Static bearer token, used directly without an OAuth2 exchange. */
  readonly bearerToken?: string;
  /** Generates a bearer token, e.g. a shared-secret JWT. */
  readonly tokenGenerator?: () => Promise<string>;
}

/** Auth config for client_credentials grant type. */
export interface ClientCredentialsAuthConfig extends AuthConfigBase {
  readonly grantType: 'client_credentials';
  readonly clientSecret?: string;
}

/** Auth config for password grant type. */
export interface PasswordAuthConfig extends AuthConfigBase {
  readonly grantType: 'password';
  readonly username: string;
  readonly password: string;
}

/** Discriminated union of all auth configurations, keyed on `grantType`. */
export type AuthConfig = ClientCredentialsAuthConfig | PasswordAuthConfig;

export interface ApiConfig {
  apiUrl: string;
  readonly auth: AuthConfig;
  partyId?: string;
  userId?: string;
}

/** Full provider configuration with all API types required. */
export interface ProviderConfig {
  readonly providerName: string;
  readonly authUrl: string;
  readonly apis: Record<ApiType, ApiConfig>;
}

export interface PartialProviderConfig {
  readonly providerName: string;
  readonly authUrl: string;
  readonly apis: Partial<Record<ApiType, ApiConfig>>;
}

/** Configuration for individual HTTP requests. */
export interface RequestConfig {
  readonly contentType?: 'application/json' | 'application/octet-stream';
  readonly includeBearerToken?: boolean;
  /**
   * Socket-inactivity timeout in milliseconds for this request, overriding the client default. The timer resets on
   * every received byte, so it bounds silence rather than total duration; pass an `AbortSignal` (for example
   * `AbortSignal.timeout(ms)`) for a hard deadline. `0` disables the timer.
   */
  readonly timeoutMs?: number;
  /**
   * `'text'` resolves a successful request with the response body exactly as received (UTF-8 text) instead of the
   * parsed JSON. A JSON error body is still parsed, so error codes such as `PARTICIPANT_PRUNED_DATA_ACCESSED` reach the
   * thrown `ApiError`. Defaults to `'json'`.
   */
  readonly responseType?: 'json' | 'text';
}

/**
 * Top-level configuration for creating API clients. Most fields are mutable because `BaseClient` and `EnvLoader` merge
 * defaults into the config at construction time.
 */
export interface ClientConfig {
  readonly network: NetworkType;
  provider?: ProviderType;
  logger?: import('./logging').Logger;

  /** Log all API requests and responses to the console. Also enabled by `CANTON_DEBUG=1`. */
  debug?: boolean;

  authUrl?: string;
  /**
   * Socket-inactivity timeout in milliseconds for every HTTP request made by clients created from this config. Defaults
   * to `DEFAULT_HTTP_TIMEOUT_MS`. Use {@link RequestConfig.timeoutMs} to override it for a single request.
   */
  timeoutMs?: number;
  /** Party ID. Mutable so it can be set at runtime after client initialization (e.g., LocalNet discovery). */
  partyId?: string;
  userId?: string;
  managedParties?: string[];
  apis?: {
    LEDGER_JSON_API?: ApiConfig;
    VALIDATOR_API?: ApiConfig;
    SCAN_API?: ApiConfig;
  };
}
