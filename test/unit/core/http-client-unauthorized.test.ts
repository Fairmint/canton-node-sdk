import axios from 'axios';
import { ApiError, NetworkError, UnknownMutationOutcomeError } from '../../../src/core/errors';
import { HttpClient, type UnauthorizedRecovery } from '../../../src/core/http/HttpClient';

jest.mock('axios', () => {
  const actual = jest.requireActual('axios');
  return {
    ...actual,
    create: jest.fn(() => ({
      get: jest.fn(),
      post: jest.fn(),
      delete: jest.fn(),
      patch: jest.fn(),
      defaults: { headers: { common: {} } },
    })),
    isAxiosError: actual.isAxiosError,
    isCancel: actual.isCancel,
  };
});

const ledgerUrl = 'https://ledger.example/v2/state/ledger-end';

const invalidTokenBody = {
  code: 'NA',
  cause: 'A security-sensitive error has been received',
  context: { ledger_api_error: 'invalid token' },
};

interface MockAxiosInstance {
  readonly get: jest.Mock;
  readonly post: jest.Mock;
}

function createAxiosError(status: number, data: Record<string, unknown> = {}): Error {
  const error = new Error('Request failed');
  Object.assign(error, {
    isAxiosError: true,
    config: { method: 'get', url: ledgerUrl },
    response: {
      status,
      statusText: status === 401 ? 'Unauthorized' : 'Forbidden',
      data,
    },
  });
  return error;
}

function createClient(
  bearerTokenProvider?: () => Promise<string>,
  onUnauthorized?: UnauthorizedRecovery
): { readonly client: HttpClient; readonly axiosInstance: MockAxiosInstance } {
  const client = new HttpClient(undefined, bearerTokenProvider, {
    timeoutMs: 0,
    ...(onUnauthorized !== undefined ? { onUnauthorized } : {}),
  });
  // 401 recovery must not depend on the semantic-read retry budget.
  client.setRetryConfig({ maxRetries: 0, delayMs: 0 });
  const { results } = (axios.create as jest.Mock).mock;
  const axiosInstance = results[results.length - 1]?.value as MockAxiosInstance;
  return { client, axiosInstance };
}

describe('HttpClient bearer 401 recovery', () => {
  const authorizationOf = (call: unknown[] | undefined): unknown => {
    const config = call?.[1] as { headers?: { Authorization?: string } } | undefined;
    return config?.headers?.Authorization;
  };

  it('refreshes the bearer token after HTTP 401 and retries the request once', async () => {
    let token = 'stale-token';
    const onUnauthorized = jest.fn(async (rejectedToken: string, signal?: AbortSignal): Promise<void> => {
      expect(rejectedToken).toBe('stale-token');
      expect(signal).toBeUndefined();
      token = 'fresh-token';
    });
    const { client, axiosInstance } = createClient(async () => token, onUnauthorized);
    axiosInstance.get
      .mockRejectedValueOnce(createAxiosError(401, invalidTokenBody))
      .mockResolvedValueOnce({ data: { offset: 4 } });

    await expect(client.makeGetRequest(ledgerUrl, { includeBearerToken: true })).resolves.toEqual({ offset: 4 });

    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(axiosInstance.get).toHaveBeenCalledTimes(2);
    expect(authorizationOf(axiosInstance.get.mock.calls[0])).toBe('Bearer stale-token');
    expect(authorizationOf(axiosInstance.get.mock.calls[1])).toBe('Bearer fresh-token');
  });

  it('forwards the caller signal into the unauthorized recovery', async () => {
    let token = 'stale-token';
    const controller = new AbortController();
    const onUnauthorized = jest.fn(async (_rejectedToken: string, signal?: AbortSignal): Promise<void> => {
      expect(signal).toBe(controller.signal);
      token = 'fresh-token';
    });
    const { client, axiosInstance } = createClient(async () => token, onUnauthorized);
    axiosInstance.get
      .mockRejectedValueOnce(createAxiosError(401, invalidTokenBody))
      .mockResolvedValueOnce({ data: { offset: 5 } });

    await expect(
      client.makeGetRequest(ledgerUrl, { includeBearerToken: true }, { signal: controller.signal })
    ).resolves.toEqual({ offset: 5 });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('surfaces an ApiError when the retry is also HTTP 401', async () => {
    let token = 'stale-token';
    const onUnauthorized = jest.fn(async (): Promise<void> => {
      token = 'fresh-token';
    });
    const { client, axiosInstance } = createClient(async () => token, onUnauthorized);
    axiosInstance.get
      .mockRejectedValueOnce(createAxiosError(401, invalidTokenBody))
      .mockRejectedValueOnce(createAxiosError(401, invalidTokenBody));

    let failure: unknown;
    try {
      await client.makeGetRequest(ledgerUrl, { includeBearerToken: true });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(ApiError);
    const apiError = failure as ApiError;
    expect(apiError.status).toBe(401);
    expect(apiError.message).toContain(
      'HTTP 401: NA (cause: A security-sensitive error has been received) [context: ledger_api_error=invalid token]'
    );
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(axiosInstance.get).toHaveBeenCalledTimes(2);
    expect(authorizationOf(axiosInstance.get.mock.calls[1])).toBe('Bearer fresh-token');
  });

  it('does not refresh again when a later read attempt also receives HTTP 401', async () => {
    let token = 'stale-token';
    const onUnauthorized = jest.fn(async (): Promise<void> => {
      token = 'fresh-token';
    });
    const { client, axiosInstance } = createClient(async () => token, onUnauthorized);
    client.setRetryConfig({ maxRetries: 2, delayMs: 0 });
    axiosInstance.get
      .mockRejectedValueOnce(createAxiosError(401, invalidTokenBody))
      .mockRejectedValueOnce(createAxiosError(503))
      .mockRejectedValueOnce(createAxiosError(401, invalidTokenBody));

    await expect(client.makeGetRequest(ledgerUrl, { includeBearerToken: true })).rejects.toBeInstanceOf(ApiError);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(axiosInstance.get).toHaveBeenCalledTimes(3);
  });

  it('does not consume the read retry budget on the 401 recovery', async () => {
    let token = 'stale-token';
    const onUnauthorized = jest.fn(async (): Promise<void> => {
      token = 'fresh-token';
    });
    const { client, axiosInstance } = createClient(async () => token, onUnauthorized);
    client.setRetryConfig({ maxRetries: 1, delayMs: 0 });
    axiosInstance.get
      .mockRejectedValueOnce(createAxiosError(401, invalidTokenBody))
      .mockRejectedValueOnce(createAxiosError(503))
      .mockResolvedValueOnce({ data: { offset: 9 } });

    await expect(client.makeGetRequest(ledgerUrl, { includeBearerToken: true })).resolves.toEqual({ offset: 9 });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(axiosInstance.get).toHaveBeenCalledTimes(3);
  });

  it('does not retry HTTP 403', async () => {
    const onUnauthorized = jest.fn(async (): Promise<void> => undefined);
    const { client, axiosInstance } = createClient(async () => 'stale-token', onUnauthorized);
    client.setRetryConfig({ maxRetries: 5, delayMs: 0 });
    axiosInstance.get.mockRejectedValueOnce(createAxiosError(403, { code: 'FORBIDDEN' }));

    await expect(client.makeGetRequest(ledgerUrl, { includeBearerToken: true })).rejects.toMatchObject({
      name: 'ApiError',
      status: 403,
    });
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(axiosInstance.get).toHaveBeenCalledTimes(1);
  });

  it('does not retry HTTP 401 on a request that did not send a bearer token', async () => {
    const provider = jest.fn(async (): Promise<string> => 'stale-token');
    const onUnauthorized = jest.fn(async (): Promise<void> => undefined);
    const { client, axiosInstance } = createClient(provider, onUnauthorized);
    client.setRetryConfig({ maxRetries: 5, delayMs: 0 });
    axiosInstance.get.mockRejectedValueOnce(createAxiosError(401, invalidTokenBody));

    await expect(client.makeGetRequest(ledgerUrl)).rejects.toBeInstanceOf(ApiError);
    expect(provider).not.toHaveBeenCalled();
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(axiosInstance.get).toHaveBeenCalledTimes(1);
  });

  it('does not retry HTTP 401 when no unauthorized recovery is configured', async () => {
    const provider = jest.fn(async (): Promise<string> => 'stale-token');
    const { client, axiosInstance } = createClient(provider);
    axiosInstance.get.mockRejectedValueOnce(createAxiosError(401, invalidTokenBody));

    await expect(client.makeGetRequest(ledgerUrl, { includeBearerToken: true })).rejects.toBeInstanceOf(ApiError);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(axiosInstance.get).toHaveBeenCalledTimes(1);
  });

  it('retries a rejected mutation once and keeps the original body', async () => {
    let token = 'stale-token';
    const onUnauthorized = jest.fn(async (): Promise<void> => {
      token = 'fresh-token';
    });
    const { client, axiosInstance } = createClient(async () => token, onUnauthorized);
    const body = { commandId: 'cmd-1' };
    axiosInstance.post
      .mockRejectedValueOnce(createAxiosError(401, invalidTokenBody))
      .mockResolvedValueOnce({ data: { ok: true } });

    await expect(client.makePostRequest(ledgerUrl, body, { includeBearerToken: true })).resolves.toEqual({
      ok: true,
    });

    expect(axiosInstance.post).toHaveBeenCalledTimes(2);
    expect(axiosInstance.post.mock.calls[0]?.[1]).toEqual(body);
    expect(axiosInstance.post.mock.calls[1]?.[1]).toEqual(body);
    expect(body).toEqual({ commandId: 'cmd-1' });
    const retryConfig = axiosInstance.post.mock.calls[1]?.[2] as { headers?: { Authorization?: string } };
    expect(retryConfig.headers?.Authorization).toBe('Bearer fresh-token');
  });

  it('surfaces an ApiError, not an unknown mutation outcome, when a mutation retry is also HTTP 401', async () => {
    let token = 'stale-token';
    const onUnauthorized = jest.fn(async (): Promise<void> => {
      token = 'fresh-token';
    });
    const { client, axiosInstance } = createClient(async () => token, onUnauthorized);
    axiosInstance.post
      .mockRejectedValueOnce(createAxiosError(401, invalidTokenBody))
      .mockRejectedValueOnce(createAxiosError(401, invalidTokenBody));

    let failure: unknown;
    try {
      await client.makePostRequest(ledgerUrl, { commandId: 'cmd-1' }, { includeBearerToken: true });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).not.toBeInstanceOf(UnknownMutationOutcomeError);
    expect(failure).not.toBeInstanceOf(NetworkError);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(axiosInstance.post).toHaveBeenCalledTimes(2);
  });

  it('trusts a zero redirect count over a normalized response URL', async () => {
    let token = 'stale-token';
    const onUnauthorized = jest.fn(async (): Promise<void> => {
      token = 'fresh-token';
    });
    const { client, axiosInstance } = createClient(async () => token, onUnauthorized);
    const rejected = createAxiosError(401, invalidTokenBody);
    Object.assign(rejected, {
      request: {
        res: { responseUrl: 'https://ledger.example/v2/commands' },
        _redirectable: { _redirectCount: 0 },
        getHeader: () => 'Bearer stale-token',
      },
    });
    axiosInstance.post.mockRejectedValueOnce(rejected).mockResolvedValueOnce({ data: { ok: true } });

    await expect(
      client.makePostRequest(
        'https://ledger.example:443/v2/commands',
        { commandId: 'cmd-1' },
        { includeBearerToken: true }
      )
    ).resolves.toEqual({ ok: true });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('replays with an explicitly returned token even when it matches the rejected token', async () => {
    const provider = jest.fn(async (): Promise<string> => 'same-token');
    const client = new HttpClient(undefined, provider, {
      timeoutMs: 0,
      onUnauthorized: async (): Promise<string> => 'same-token',
    });
    client.setRetryConfig({ maxRetries: 0, delayMs: 0 });
    const { results } = (axios.create as jest.Mock).mock;
    const axiosInstance = results[results.length - 1]?.value as MockAxiosInstance;
    axiosInstance.get
      .mockRejectedValueOnce(createAxiosError(401, invalidTokenBody))
      .mockResolvedValueOnce({ data: { offset: 9 } });

    await expect(client.makeGetRequest(ledgerUrl, { includeBearerToken: true })).resolves.toEqual({ offset: 9 });
    expect(provider).toHaveBeenCalledTimes(1);
    expect(authorizationOf(axiosInstance.get.mock.calls[1])).toBe('Bearer same-token');
  });

  it('does not replay a redirected mutation when token eviction throws', async () => {
    const client = new HttpClient(undefined, async () => 'stale-token', {
      timeoutMs: 0,
      onBearerTokenRejected: (): void => {
        throw new NetworkError('cache eviction failed');
      },
    });
    client.setRetryConfig({ maxRetries: 0, delayMs: 0 });
    const { results } = (axios.create as jest.Mock).mock;
    const axiosInstance = results[results.length - 1]?.value as MockAxiosInstance;
    const rejected = createAxiosError(401, invalidTokenBody);
    Object.assign(rejected, {
      request: {
        res: { responseUrl: 'https://ledger.example/after' },
        _redirectable: { _redirectCount: 1 },
        getHeader: () => 'Bearer stale-token',
      },
    });
    axiosInstance.post.mockRejectedValue(rejected);

    await expect(
      client.makePostRequest(
        'https://ledger.example/v2/commands',
        { commandId: 'cmd-1' },
        { includeBearerToken: true },
        { retry: { kind: 'exact-body', maxAttempts: 3 } }
      )
    ).rejects.toBeInstanceOf(UnknownMutationOutcomeError);
    expect(axiosInstance.post).toHaveBeenCalledTimes(1);
  });

  it('propagates a token-refresh failure without retrying the ledger call', async () => {
    const refreshError = new Error('refresh failed');
    const onUnauthorized = jest.fn(async (): Promise<void> => {
      throw refreshError;
    });
    const { client, axiosInstance } = createClient(async () => 'stale-token', onUnauthorized);
    axiosInstance.get.mockRejectedValueOnce(createAxiosError(401, invalidTokenBody));

    await expect(client.makeGetRequest(ledgerUrl, { includeBearerToken: true })).rejects.toBe(refreshError);
    expect(axiosInstance.get).toHaveBeenCalledTimes(1);
  });
});
