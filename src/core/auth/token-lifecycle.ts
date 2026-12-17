import axios from 'axios';
import { BaseError } from '../base-error';
import { type ErrorContext } from '../errors';

/** OAuth2 client credentials or password grant. */
export interface OAuth2Auth {
  readonly type: 'oauth2';
  readonly tokenUrl: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly audience?: string;
  readonly scope?: string;
  readonly grantType?: 'client_credentials' | 'password';
  readonly username?: string;
  readonly password?: string;
}

/** Static bearer token. */
export interface BearerAuth {
  readonly type: 'bearer';
  readonly token: string;
}

/** Async token generator with optional cache duration. */
export interface TokenGeneratorAuth {
  readonly type: 'generator';
  readonly generate: () => Promise<string>;
  readonly cacheDurationMs?: number;
}

/** No authentication. */
export interface NoAuth {
  readonly type: 'none';
}

/** Token acquisition strategy handled by {@link TokenLifecycleManager}. */
export type TokenAuthConfig = OAuth2Auth | BearerAuth | TokenGeneratorAuth | NoAuth;

/** Minimal logger interface. All methods are optional; only implement what you need. */
export interface TokenLifecycleLogger {
  debug?(message: string, context?: Record<string, unknown>): void;
  info?(message: string, context?: Record<string, unknown>): void;
  warn?(message: string, context?: Record<string, unknown>): void;
  error?(message: string, context?: Record<string, unknown>): void;
}

/** Raised when a token cannot be obtained for a reason other than an HTTP response (bad config, missing token). */
export class TokenAuthenticationError extends BaseError {
  public override readonly name: string;

  constructor(message: string, context?: ErrorContext) {
    super(message, 'AUTHENTICATION_ERROR', context);
    this.name = 'AuthenticationError';
  }
}

/** Raised when the token endpoint answers with an HTTP error, or no response arrives (then `status` is unset). */
export class TokenHttpError extends BaseError {
  public override readonly name: string;

  constructor(
    message: string,
    public readonly status?: number,
    public readonly statusText?: string,
    response?: ErrorContext
  ) {
    super(message, 'HTTP_ERROR', response);
    this.name = 'HttpError';
  }
}

const DEFAULT_GENERATOR_CACHE_MS = 60_000;
const DEFAULT_REFRESH_BUFFER_MS = 5 * 60 * 1000;

/** Manages token lifecycle (acquire, cache, refresh window) for all supported auth strategies. */
export class TokenLifecycleManager {
  private bearerToken: string | null = null;
  private tokenExpiry: number | null = null;
  private tokenIssuedAt: number | null = null;

  constructor(
    private readonly authConfig: TokenAuthConfig,
    private readonly logger?: TokenLifecycleLogger
  ) {}

  public async authenticate(): Promise<string> {
    if (this.isTokenValid() && this.bearerToken !== null) {
      return this.bearerToken;
    }

    switch (this.authConfig.type) {
      case 'none':
        return '';
      case 'bearer':
        this.bearerToken = this.authConfig.token;
        return this.bearerToken;
      case 'generator': {
        this.bearerToken = await this.authConfig.generate();
        this.tokenIssuedAt = Date.now();
        this.tokenExpiry = this.tokenIssuedAt + (this.authConfig.cacheDurationMs ?? DEFAULT_GENERATOR_CACHE_MS);
        return this.bearerToken;
      }
      case 'oauth2':
        return this.authenticateOAuth2(this.authConfig);
      default:
        throw new TokenAuthenticationError(`Unsupported auth type: ${(this.authConfig as { type: string }).type}`);
    }
  }

  public clearToken(): void {
    this.bearerToken = null;
    this.tokenExpiry = null;
    this.tokenIssuedAt = null;
  }

  /** The cached bearer token, or null when the cache is empty. Does not acquire or refresh. */
  public getCachedToken(): string | null {
    return this.bearerToken;
  }

  public getTokenExpiryTime(): number | null {
    return this.tokenExpiry;
  }

  public getTokenIssuedAt(): number | null {
    return this.tokenIssuedAt;
  }

  public getTokenLifetimeMs(): number | null {
    if (this.tokenIssuedAt === null || this.tokenExpiry === null) {
      return null;
    }
    return this.tokenExpiry - this.tokenIssuedAt;
  }

  private async authenticateOAuth2(config: OAuth2Auth): Promise<string> {
    const grantType = config.grantType ?? 'client_credentials';
    const formData = new URLSearchParams();
    formData.append('grant_type', grantType);
    formData.append('client_id', config.clientId);

    if (grantType === 'client_credentials' && config.clientSecret !== undefined && config.clientSecret !== '') {
      formData.append('client_secret', config.clientSecret);
    }
    if (config.audience !== undefined && config.audience !== '') {
      formData.append('audience', config.audience);
    }
    if (config.scope !== undefined && config.scope !== '') {
      formData.append('scope', config.scope);
    }
    if (grantType === 'password') {
      if (
        config.username === undefined ||
        config.username === '' ||
        config.password === undefined ||
        config.password === ''
      ) {
        throw new TokenAuthenticationError('Password grant requires username and password');
      }
      formData.append('username', config.username);
      formData.append('password', config.password);
    }

    try {
      const response = await axios.post<{ access_token?: unknown; expires_in?: unknown }>(
        config.tokenUrl,
        formData.toString(),
        { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
      );

      const accessToken = response.data.access_token;
      if (typeof accessToken !== 'string' || accessToken === '') {
        throw new TokenAuthenticationError(`Authentication response missing access_token from ${config.tokenUrl}`);
      }

      const expiresIn = response.data.expires_in;
      this.bearerToken = accessToken;
      this.tokenIssuedAt = Date.now();
      // Every acquisition sets the expiry, so a refreshed token never inherits the previous deadline. A missing,
      // non-numeric or zero `expires_in` means the server gave no lifetime: the token is kept until cleared.
      this.tokenExpiry =
        typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0
          ? this.tokenIssuedAt + expiresIn * 1000
          : null;

      this.logger?.debug?.('OAuth2 token acquired', {
        tokenUrl: config.tokenUrl,
        expiresIn,
      });
      return accessToken;
    } catch (error) {
      if (error instanceof TokenAuthenticationError) {
        throw error;
      }
      if (axios.isAxiosError(error)) {
        const status = error.response?.status;
        const errorData =
          error.response?.data !== undefined ? JSON.stringify(error.response.data, null, 2) : error.message;
        throw new TokenHttpError(
          `Authentication failed for ${config.tokenUrl}: ${String(status)} ${errorData}`,
          status,
          error.response?.statusText
        );
      }
      throw new TokenAuthenticationError(
        `Authentication failed for ${config.tokenUrl}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private isTokenValid(): boolean {
    if (this.bearerToken === null) {
      return false;
    }
    if (this.tokenExpiry === null) {
      return true;
    }

    const lifetimeMs = this.getTokenLifetimeMs();
    const bufferMs =
      lifetimeMs !== null ? Math.min(DEFAULT_REFRESH_BUFFER_MS, Math.floor(lifetimeMs / 2)) : DEFAULT_REFRESH_BUFFER_MS;
    return Date.now() < this.tokenExpiry - bufferMs;
  }
}
