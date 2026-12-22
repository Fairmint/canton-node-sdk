import { type PartyId, type UserId } from './branded-types';
import { ConfigurationError } from './errors';
import { HttpClient } from './http/HttpClient';
import { type HttpReadRequestOptions, type HttpRequestOptions } from './http/request-retry';
import { type CantonRuntime } from './runtime';
import {
  type ApiType,
  type ClientConfig,
  type NetworkType,
  type PartialProviderConfig,
  type ProviderType,
  type RequestConfig,
} from './types';

/** Abstract base class providing common functionality for all API clients */
export abstract class BaseClient {
  protected config: PartialProviderConfig;
  protected apiType: ApiType;
  protected clientConfig: ClientConfig;
  protected runtime: CantonRuntime;
  protected httpClient: HttpClient;

  constructor(apiType: ApiType, runtime: CantonRuntime) {
    this.apiType = apiType;
    this.runtime = runtime;
    this.clientConfig = runtime.createClientConfig(apiType);

    const validatedApiConfig = this.clientConfig.apis?.[apiType];
    if (!validatedApiConfig) {
      throw new ConfigurationError(`API configuration not found for ${apiType}`);
    }

    this.config = {
      providerName: this.clientConfig.provider
        ? `${this.clientConfig.provider}_${this.clientConfig.network}`
        : this.clientConfig.network,
      authUrl: this.clientConfig.authUrl ?? '',
      apis: {
        [apiType]: validatedApiConfig,
      },
    };

    const apiConfig = this.config.apis[this.apiType];
    if (!apiConfig) {
      throw new ConfigurationError(`API configuration not found for ${this.apiType}`);
    }

    const { timeoutMs } = this.clientConfig;
    const authenticationManager = (): ReturnType<CantonRuntime['getAuthenticationManager']> =>
      this.runtime.getAuthenticationManager(this.config.authUrl, apiConfig.auth);
    this.httpClient = new HttpClient(
      this.clientConfig.logger,
      async (signal?: AbortSignal) => authenticationManager().authenticate(timeoutMs, signal),
      {
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        onUnauthorized: async (rejectedToken, signal): Promise<string> =>
          authenticationManager().refreshAfterUnauthorized(rejectedToken, timeoutMs, signal),
        onBearerTokenRejected: (rejectedToken): void => {
          authenticationManager().invalidateRejectedToken(rejectedToken);
        },
      }
    );
  }

  /** Returns a bearer token, waiting at most the client's `timeoutMs`; aborting `signal` stops the wait at once. */
  public async authenticate(signal?: AbortSignal): Promise<string> {
    const apiConfig = this.config.apis[this.apiType];
    if (!apiConfig) {
      throw new ConfigurationError(`API configuration not found for ${this.apiType}`);
    }
    return this.runtime
      .getAuthenticationManager(this.config.authUrl, apiConfig.auth)
      .authenticate(this.clientConfig.timeoutMs, signal);
  }

  /** Clears the cached token, so the next `authenticate()` fetches a new one. */
  public clearToken(): void {
    const apiConfig = this.config.apis[this.apiType];
    if (!apiConfig) {
      throw new ConfigurationError(`API configuration not found for ${this.apiType}`);
    }
    this.runtime.getAuthenticationManager(this.config.authUrl, apiConfig.auth).clearToken();
  }

  /**
   * Drops `rejectedToken` when it is still cached, without fetching a replacement; a newer cached token is left alone.
   * For a rejected bearer token whose request will not be retried.
   */
  public invalidateRejectedToken(rejectedToken: string): void {
    const apiConfig = this.config.apis[this.apiType];
    if (!apiConfig) {
      throw new ConfigurationError(`API configuration not found for ${this.apiType}`);
    }
    this.runtime.getAuthenticationManager(this.config.authUrl, apiConfig.auth).invalidateRejectedToken(rejectedToken);
  }

  /**
   * Drops `rejectedToken` when it is still cached, then authenticates; concurrent callers share one token request. For
   * a bearer token the ledger rejects although this client still considers it valid.
   */
  public async refreshRejectedToken(rejectedToken: string, signal?: AbortSignal): Promise<string> {
    const apiConfig = this.config.apis[this.apiType];
    if (!apiConfig) {
      throw new ConfigurationError(`API configuration not found for ${this.apiType}`);
    }
    const token = await this.runtime
      .getAuthenticationManager(this.config.authUrl, apiConfig.auth)
      .refreshAfterUnauthorized(rejectedToken, this.clientConfig.timeoutMs, signal);
    return token;
  }

  /** Expiry of the current token in milliseconds since epoch, or null if not available. */
  public getTokenExpiryTime(): number | null {
    const apiConfig = this.config.apis[this.apiType];
    if (!apiConfig) {
      throw new ConfigurationError(`API configuration not found for ${this.apiType}`);
    }
    return this.runtime.getAuthenticationManager(this.config.authUrl, apiConfig.auth).getTokenExpiryTime();
  }

  /** When the current token was issued, in milliseconds since epoch, or null if not available. */
  public getTokenIssuedAt(): number | null {
    const apiConfig = this.config.apis[this.apiType];
    if (!apiConfig) {
      throw new ConfigurationError(`API configuration not found for ${this.apiType}`);
    }
    return this.runtime.getAuthenticationManager(this.config.authUrl, apiConfig.auth).getTokenIssuedAt();
  }

  /** Lifetime of the current token in milliseconds, or null if not available. */
  public getTokenLifetimeMs(): number | null {
    const apiConfig = this.config.apis[this.apiType];
    if (!apiConfig) {
      throw new ConfigurationError(`API configuration not found for ${this.apiType}`);
    }
    return this.runtime.getAuthenticationManager(this.config.authUrl, apiConfig.auth).getTokenLifetimeMs();
  }

  public async makeGetRequest<T>(
    url: string,
    config: RequestConfig = {},
    options: HttpReadRequestOptions<undefined> = {}
  ): Promise<T> {
    return this.httpClient.makeGetRequest<T>(url, config, options);
  }

  public async makePostRequest<T, Body = unknown>(
    url: string,
    data: Body,
    config: RequestConfig = {},
    options: HttpRequestOptions<Body> = {}
  ): Promise<T> {
    return this.httpClient.makePostRequest<T, Body>(url, data, config, options);
  }

  public async makeDeleteRequest<T>(
    url: string,
    config: RequestConfig = {},
    options: HttpRequestOptions<undefined> = {}
  ): Promise<T> {
    return this.httpClient.makeDeleteRequest<T>(url, config, options);
  }

  public async makePatchRequest<T, Body = unknown>(
    url: string,
    data: Body,
    config: RequestConfig = {},
    options: HttpRequestOptions<Body> = {}
  ): Promise<T> {
    return this.httpClient.makePatchRequest<T, Body>(url, data, config, options);
  }

  public getLogger(): import('./logging').Logger | undefined {
    return this.clientConfig.logger;
  }

  public getApiUrl(): string {
    const apiConfig = this.config.apis[this.apiType];
    if (!apiConfig?.apiUrl) {
      throw new ConfigurationError(`API URL not configured for ${this.apiType}`);
    }
    return apiConfig.apiUrl;
  }

  public getPartyId(): PartyId {
    const apiConfig = this.config.apis[this.apiType];
    if (apiConfig?.partyId) {
      return apiConfig.partyId as PartyId;
    }
    if (this.clientConfig.partyId) {
      return this.clientConfig.partyId as PartyId;
    }
    throw new ConfigurationError(`Party ID not configured. Set partyId in client config or call setPartyId().`);
  }

  /** Sets the party ID, e.g. on LocalNet, where it is discovered at runtime. */
  public setPartyId(partyId: PartyId | string): void {
    this.clientConfig.partyId = partyId;
  }

  public getUserId(): UserId | undefined {
    const apiConfig = this.config.apis[this.apiType];
    if (apiConfig?.userId) {
      return apiConfig.userId as UserId;
    }
    return this.clientConfig.userId as UserId | undefined;
  }

  public getManagedParties(): readonly string[] {
    return this.clientConfig.managedParties ?? [];
  }

  public buildPartyList(additionalParties: readonly string[] = []): string[] {
    const managedParties = this.getManagedParties();
    const partyId = this.getPartyId();

    const partyList: string[] = [...additionalParties, ...managedParties];

    if (!partyList.includes(partyId)) {
      partyList.push(partyId);
    }

    return [...new Set(partyList)];
  }

  public getNetwork(): NetworkType {
    return this.clientConfig.network;
  }

  public getProvider(): ProviderType | undefined {
    return this.clientConfig.provider;
  }

  public getRuntime(): CantonRuntime {
    return this.runtime;
  }

  public getProviderName(): string {
    return this.config.providerName;
  }

  public getAuthUrl(): string {
    return this.config.authUrl;
  }

  public getApiType(): ApiType {
    return this.apiType;
  }
}
