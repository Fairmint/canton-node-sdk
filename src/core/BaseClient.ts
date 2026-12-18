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

    // Validate that the required API configuration is present
    const validatedApiConfig = this.clientConfig.apis?.[apiType];
    if (!validatedApiConfig) {
      throw new ConfigurationError(`API configuration not found for ${apiType}`);
    }

    // Build provider configuration from the provided config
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

  /**
   * Bounded by the client's configured `timeoutMs`, same as every other request this client makes. `signal` is optional
   * since this is a standalone public method with no caller-supplied signal today; future callers that do have one can
   * pass it through to stop waiting immediately on abort instead of the full `timeoutMs`.
   */
  public async authenticate(signal?: AbortSignal): Promise<string> {
    const apiConfig = this.config.apis[this.apiType];
    if (!apiConfig) {
      throw new ConfigurationError(`API configuration not found for ${this.apiType}`);
    }
    return this.runtime
      .getAuthenticationManager(this.config.authUrl, apiConfig.auth)
      .authenticate(this.clientConfig.timeoutMs, signal);
  }

  /**
   * Clears the cached authentication token, forcing a refresh on the next authenticate() call. Useful when a token has
   * expired mid-operation (e.g., during a long-running WebSocket stream).
   */
  public clearToken(): void {
    const apiConfig = this.config.apis[this.apiType];
    if (!apiConfig) {
      throw new ConfigurationError(`API configuration not found for ${this.apiType}`);
    }
    this.runtime.getAuthenticationManager(this.config.authUrl, apiConfig.auth).clearToken();
  }

  /**
   * Drop `rejectedToken` when it is still cached, without fetching a replacement. A newer cached token is left alone.
   * Used when a bearer token was rejected and this call will not retry: a second WebSocket handshake 401, or a second
   * redacted WebSocket error frame that still looks unauthenticated.
   */
  public invalidateRejectedToken(rejectedToken: string): void {
    const apiConfig = this.config.apis[this.apiType];
    if (!apiConfig) {
      throw new ConfigurationError(`API configuration not found for ${this.apiType}`);
    }
    this.runtime.getAuthenticationManager(this.config.authUrl, apiConfig.auth).invalidateRejectedToken(rejectedToken);
  }

  /**
   * Drop `rejectedToken` when it is still cached, then authenticate. Concurrent callers share one token request. Used
   * after the ledger rejects a bearer token this client still considers valid (HTTP 401, a WebSocket handshake 401, or
   * a redacted security-sensitive WebSocket error frame).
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

  /**
   * Returns the token expiry timestamp in milliseconds since epoch, or null if not available. Use this to schedule
   * proactive token refresh before expiration, especially for long-running WebSocket connections.
   */
  public getTokenExpiryTime(): number | null {
    const apiConfig = this.config.apis[this.apiType];
    if (!apiConfig) {
      throw new ConfigurationError(`API configuration not found for ${this.apiType}`);
    }
    return this.runtime.getAuthenticationManager(this.config.authUrl, apiConfig.auth).getTokenExpiryTime();
  }

  /** Returns the timestamp when the current token was issued, in milliseconds since epoch, or null if not available. */
  public getTokenIssuedAt(): number | null {
    const apiConfig = this.config.apis[this.apiType];
    if (!apiConfig) {
      throw new ConfigurationError(`API configuration not found for ${this.apiType}`);
    }
    return this.runtime.getAuthenticationManager(this.config.authUrl, apiConfig.auth).getTokenIssuedAt();
  }

  /**
   * Returns the token lifetime in milliseconds, or null if not available. Useful for calculating when to schedule
   * proactive token refresh (e.g., at 50% of lifetime or 2 minutes before expiry, whichever is later).
   */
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
    // Use provided configuration first, fall back to API config
    const apiConfig = this.config.apis[this.apiType];
    if (apiConfig?.partyId) {
      return apiConfig.partyId as PartyId;
    }
    if (this.clientConfig.partyId) {
      return this.clientConfig.partyId as PartyId;
    }
    throw new ConfigurationError(`Party ID not configured. Set partyId in client config or call setPartyId().`);
  }

  /**
   * Set the party ID for this client. Useful for LocalNet where party ID is discovered at runtime after client
   * initialization.
   */
  public setPartyId(partyId: PartyId | string): void {
    this.clientConfig.partyId = partyId;
  }

  public getUserId(): UserId | undefined {
    // Use provided configuration first, fall back to API config
    const apiConfig = this.config.apis[this.apiType];
    if (apiConfig?.userId) {
      return apiConfig.userId as UserId;
    }
    return this.clientConfig.userId as UserId | undefined;
  }

  public getManagedParties(): readonly string[] {
    // For now, always use environment variables for managed parties
    // as this is not typically provided in the API config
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
