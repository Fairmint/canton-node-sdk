import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { AuthenticationManager } from '../../../src/core/auth/AuthenticationManager';
import { TokenLifecycleManager } from '../../../src/core/auth/token-lifecycle';
import { BaseClient } from '../../../src/core/BaseClient';
import { ApiError, TimeoutError, UnknownMutationOutcomeError } from '../../../src/core/errors';
import { CantonRuntime } from '../../../src/core/runtime';
import type { AuthConfig, ClientConfig } from '../../../src/core/types';

const invalidTokenBody = {
  code: 'NA',
  cause: 'A security-sensitive error has been received',
  context: { ledger_api_error: 'invalid token' },
};

async function startServer(onRequest: http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(onRequest);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}

function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function writeToken(res: http.ServerResponse, accessToken: string): void {
  writeJson(res, 200, { access_token: accessToken, token_type: 'Bearer', expires_in: 3600 });
}

function createAuthConfig(): AuthConfig {
  return { grantType: 'client_credentials', clientId: 'client', clientSecret: 'secret' };
}

class ProbeClient extends BaseClient {
  public constructor(runtime: CantonRuntime) {
    super('LEDGER_JSON_API', runtime);
  }

  public async read(url: string): Promise<{ offset: number }> {
    return this.makeGetRequest(url, { includeBearerToken: true });
  }

  public async readUnauthenticated(url: string): Promise<{ offset: number }> {
    return this.makeGetRequest(url);
  }

  public async mutate(url: string, body: { readonly commandId: string }): Promise<{ ok: boolean }> {
    return this.makePostRequest(url, body, { includeBearerToken: true });
  }

  public async postRead(url: string, body: { readonly contractId: string }): Promise<{ ok: boolean }> {
    return this.makePostRequest(url, body, { includeBearerToken: true }, { requestSemantics: 'read' });
  }

  public async readTimed(url: string, timeoutMs: number): Promise<{ offset: number }> {
    return this.makeGetRequest(url, { includeBearerToken: true, timeoutMs });
  }
}

function createProbe(authUrl: string, timeoutMs = 5_000): ProbeClient {
  const config: ClientConfig = {
    network: 'devnet',
    authUrl,
    timeoutMs,
    logger: { logRequestResponse: async (): Promise<void> => undefined },
    apis: {
      LEDGER_JSON_API: {
        apiUrl: authUrl,
        auth: createAuthConfig(),
      },
    },
  };
  return new ProbeClient(new CantonRuntime(config));
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

describe('AuthenticationManager.refreshAfterUnauthorized', () => {
  it('shares one token request across concurrent callers and does not clear a newer token', async () => {
    let tokenRequests = 0;
    let releaseRefresh: () => void = () => undefined;
    const refreshHeld = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const server = await startServer((_req, res) => {
      tokenRequests += 1;
      if (tokenRequests === 1) {
        writeToken(res, 'stale-token');
        return;
      }
      void refreshHeld.then(() => {
        writeToken(res, 'fresh-token');
      });
    });

    const clearTokenSpy = jest.spyOn(TokenLifecycleManager.prototype, 'clearToken');
    try {
      const manager = new AuthenticationManager(`${server.url}/oauth`, createAuthConfig());
      await expect(manager.authenticate(0)).resolves.toBe('stale-token');

      const first = manager.refreshAfterUnauthorized('stale-token', 0);
      const second = manager.refreshAfterUnauthorized('stale-token', 0);
      expect(clearTokenSpy).toHaveBeenCalledTimes(1);
      releaseRefresh();

      await expect(Promise.all([first, second])).resolves.toEqual(['fresh-token', 'fresh-token']);
      expect(tokenRequests).toBe(2);

      await expect(manager.refreshAfterUnauthorized('stale-token', 0)).resolves.toBe('fresh-token');
      expect(clearTokenSpy).toHaveBeenCalledTimes(1);
      expect(tokenRequests).toBe(2);
    } finally {
      releaseRefresh();
      clearTokenSpy.mockRestore();
      await server.close();
    }
  });

  it('releases a timed-out refresh so the next authentication starts a new token request', async () => {
    let tokenRequests = 0;
    const releaseLate: Array<() => void> = [];
    const server = await startServer((_req, res) => {
      tokenRequests += 1;
      if (tokenRequests === 1) {
        writeToken(res, 'stale-token');
        return;
      }
      if (tokenRequests === 2) {
        releaseLate.push(() => {
          writeToken(res, 'late-token');
        });
        return;
      }
      writeToken(res, 'fresh-token');
    });

    try {
      const manager = new AuthenticationManager(`${server.url}/oauth`, createAuthConfig());
      await expect(manager.authenticate(0)).resolves.toBe('stale-token');
      const startedAt = Date.now();
      await expect(manager.refreshAfterUnauthorized('stale-token', 50)).rejects.toBeInstanceOf(TimeoutError);
      expect(Date.now() - startedAt).toBeLessThan(2000);
      expect(tokenRequests).toBe(2);

      for (const release of releaseLate) {
        try {
          release();
        } catch {
          // The timed-out request is aborted, so its socket may already be gone.
        }
      }
      await expect(manager.authenticate(1000)).resolves.toBe('fresh-token');
      expect(tokenRequests).toBe(3);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 30);
      });
      await expect(manager.authenticate(0)).resolves.toBe('fresh-token');
    } finally {
      for (const release of releaseLate) {
        try {
          release();
        } catch {
          // The timed-out request is aborted, so its socket may already be gone.
        }
      }
      await server.close();
    }
  });

  it('keeps a shared refresh running when only one waiter times out', async () => {
    let tokenRequests = 0;
    let releaseRefresh: () => void = () => undefined;
    const refreshHeld = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const server = await startServer((_req, res) => {
      tokenRequests += 1;
      if (tokenRequests === 1) {
        writeToken(res, 'stale-token');
        return;
      }
      void refreshHeld.then(() => {
        writeToken(res, 'fresh-token');
      });
    });

    try {
      const manager = new AuthenticationManager(`${server.url}/oauth`, createAuthConfig());
      await expect(manager.authenticate(0)).resolves.toBe('stale-token');
      const shortWait = manager.refreshAfterUnauthorized('stale-token', 50);
      const longWait = manager.refreshAfterUnauthorized('stale-token', 2_000);
      await expect(shortWait).rejects.toBeInstanceOf(TimeoutError);
      expect(tokenRequests).toBe(2);
      releaseRefresh();
      await expect(longWait).resolves.toBe('fresh-token');
      expect(tokenRequests).toBe(2);
    } finally {
      releaseRefresh();
      await server.close();
    }
  });

  it('joins an authenticate started after the cache was cleared instead of posting again', async () => {
    let tokenRequests = 0;
    let releaseFetch: () => void = () => undefined;
    const fetchHeld = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const server = await startServer((_req, res) => {
      tokenRequests += 1;
      if (tokenRequests === 1) {
        writeToken(res, 'stale-token');
        return;
      }
      void fetchHeld.then(() => {
        writeToken(res, 'fresh-token');
      });
    });

    try {
      const manager = new AuthenticationManager(`${server.url}/oauth`, createAuthConfig());
      await expect(manager.authenticate(0)).resolves.toBe('stale-token');
      manager.invalidateRejectedToken('stale-token');
      const fetching = manager.authenticate(2_000);
      const joined = manager.refreshAfterUnauthorized('stale-token', 2_000);
      releaseFetch();
      await expect(Promise.all([fetching, joined])).resolves.toEqual(['fresh-token', 'fresh-token']);
      expect(tokenRequests).toBe(2);
    } finally {
      releaseFetch();
      await server.close();
    }
  });

  it('does not abort a 401 refresh that authenticate() has joined', async () => {
    let tokenRequests = 0;
    let releaseRefresh: () => void = () => undefined;
    const refreshHeld = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const server = await startServer((_req, res) => {
      tokenRequests += 1;
      if (tokenRequests === 1) {
        writeToken(res, 'stale-token');
        return;
      }
      void refreshHeld.then(() => {
        writeToken(res, 'fresh-token');
      });
    });

    try {
      const manager = new AuthenticationManager(`${server.url}/oauth`, createAuthConfig());
      await expect(manager.authenticate(0)).resolves.toBe('stale-token');
      const shortWait = manager.refreshAfterUnauthorized('stale-token', 50);
      const joined = manager.authenticate(2_000);
      await expect(shortWait).rejects.toBeInstanceOf(TimeoutError);
      expect(tokenRequests).toBe(2);
      releaseRefresh();
      await expect(joined).resolves.toBe('fresh-token');
      expect(tokenRequests).toBe(2);
    } finally {
      releaseRefresh();
      await server.close();
    }
  });

  it('does not let a cleared refresh overwrite a newer token', async () => {
    let tokenRequests = 0;
    let releaseLate: () => void = () => undefined;
    const lateHeld = new Promise<void>((resolve) => {
      releaseLate = resolve;
    });
    const server = await startServer((_req, res) => {
      tokenRequests += 1;
      if (tokenRequests === 1) {
        writeToken(res, 'stale-token');
        return;
      }
      if (tokenRequests === 2) {
        void lateHeld.then(() => {
          writeToken(res, 'late-token');
        });
        return;
      }
      writeToken(res, 'newer-token');
    });

    try {
      const manager = new AuthenticationManager(`${server.url}/oauth`, createAuthConfig());
      await expect(manager.authenticate(0)).resolves.toBe('stale-token');
      const lateRefresh = manager.refreshAfterUnauthorized('stale-token', 2_000);
      manager.clearToken();
      await expect(manager.authenticate(1_000)).resolves.toBe('newer-token');
      releaseLate();
      await expect(lateRefresh).resolves.toBe('newer-token');
      await expect(manager.authenticate(0)).resolves.toBe('newer-token');
      expect(tokenRequests).toBe(3);
    } finally {
      releaseLate();
      await server.close();
    }
  });

  it('resolves a cleared refresh without caching when no newer token exists yet', async () => {
    let tokenRequests = 0;
    let releaseLate: () => void = () => undefined;
    const lateHeld = new Promise<void>((resolve) => {
      releaseLate = resolve;
    });
    const server = await startServer((_req, res) => {
      tokenRequests += 1;
      if (tokenRequests === 1) {
        writeToken(res, 'stale-token');
        return;
      }
      void lateHeld.then(() => {
        writeToken(res, 'late-token');
      });
    });

    try {
      const manager = new AuthenticationManager(`${server.url}/oauth`, createAuthConfig());
      await expect(manager.authenticate(0)).resolves.toBe('stale-token');
      const lateRefresh = manager.refreshAfterUnauthorized('stale-token', 2_000);
      manager.clearToken();
      releaseLate();
      await expect(lateRefresh).resolves.toBe('late-token');
      expect(manager.getTokenExpiryTime()).toBeNull();
      expect(tokenRequests).toBe(2);
    } finally {
      releaseLate();
      await server.close();
    }
  });

  it('replays with the recovered token when clearToken drops it from the cache', async () => {
    let tokenRequests = 0;
    const ledgerAuthorization: string[] = [];
    let releaseRefresh: () => void = () => undefined;
    const refreshHeld = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const server = await startServer((req, res) => {
      const url = req.url ?? '';
      if (url.startsWith('/oauth')) {
        tokenRequests += 1;
        if (tokenRequests === 1) {
          writeToken(res, 'stale-token');
          return;
        }
        void refreshHeld.then(() => {
          writeToken(res, 'recovered-token');
        });
        return;
      }
      ledgerAuthorization.push(req.headers.authorization ?? '');
      if (ledgerAuthorization.length === 1) {
        writeJson(res, 401, invalidTokenBody);
        return;
      }
      writeJson(res, 200, { offset: 7 });
    });

    try {
      const client = createProbe(`${server.url}/oauth`);
      const reading = client.read(`${server.url}/v2/state/ledger-end`);
      const startedAt = Date.now();
      while (tokenRequests < 2) {
        if (Date.now() - startedAt > 2_000) {
          throw new Error('timed out waiting for the refresh token request');
        }
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      }
      client.clearToken();
      releaseRefresh();
      await expect(reading).resolves.toEqual({ offset: 7 });
      expect(tokenRequests).toBe(2);
      expect(ledgerAuthorization).toEqual(['Bearer stale-token', 'Bearer recovered-token']);
    } finally {
      releaseRefresh();
      await server.close();
    }
  });

  it('does not clear the cache when the caller is already aborted', async () => {
    let tokenRequests = 0;
    const server = await startServer((_req, res) => {
      tokenRequests += 1;
      writeToken(res, 'stale-token');
    });
    const clearTokenSpy = jest.spyOn(TokenLifecycleManager.prototype, 'clearToken');
    try {
      const manager = new AuthenticationManager(`${server.url}/oauth`, createAuthConfig());
      await expect(manager.authenticate(0)).resolves.toBe('stale-token');

      const controller = new AbortController();
      controller.abort();
      await expect(manager.refreshAfterUnauthorized('stale-token', 0, controller.signal)).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect(clearTokenSpy).not.toHaveBeenCalled();
      await expect(manager.authenticate(0)).resolves.toBe('stale-token');
      expect(tokenRequests).toBe(1);
    } finally {
      clearTokenSpy.mockRestore();
      await server.close();
    }
  });

  it('joins an in-flight token fetch instead of starting a second one', async () => {
    let tokenRequests = 0;
    let releaseRefresh: () => void = () => undefined;
    const refreshHeld = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const server = await startServer((_req, res) => {
      tokenRequests += 1;
      if (tokenRequests === 1) {
        writeJson(res, 200, { access_token: 'stale-token', token_type: 'Bearer', expires_in: 1 });
        return;
      }
      void refreshHeld.then(() => {
        if (!res.writableEnded) writeToken(res, 'fresh-token');
      });
    });
    const clearTokenSpy = jest.spyOn(AuthenticationManager.prototype, 'clearToken');

    try {
      const manager = new AuthenticationManager(`${server.url}/oauth`, createAuthConfig());
      await expect(manager.authenticate(0)).resolves.toBe('stale-token');
      await new Promise((resolve) => setTimeout(resolve, 1_100));

      const refreshing = manager.authenticate(0);
      const deadline = Date.now() + 2_000;
      while (tokenRequests < 2) {
        if (Date.now() > deadline)
          throw new Error(`timed out waiting for the refresh (tokenRequests=${tokenRequests})`);
        await new Promise((resolve) => setImmediate(resolve));
      }
      const joined = manager.refreshAfterUnauthorized('stale-token', 0);
      await new Promise((resolve) => setImmediate(resolve));
      expect(tokenRequests).toBe(2);
      expect(clearTokenSpy).not.toHaveBeenCalled();
      releaseRefresh();
      await expect(Promise.all([refreshing, joined])).resolves.toEqual(['fresh-token', 'fresh-token']);
      expect(tokenRequests).toBe(2);
    } finally {
      releaseRefresh();
      clearTokenSpy.mockRestore();
      await server.close();
    }
  });
});

describe('BaseClient ledger 401 recovery', () => {
  it('refreshes once after HTTP 401 and retries with the new bearer token', async () => {
    let tokenRequests = 0;
    const authorizations: string[] = [];
    const server = await startServer((_req, res) => {
      const url = _req.url ?? '';
      if (url.startsWith('/oauth')) {
        tokenRequests += 1;
        writeToken(res, tokenRequests === 1 ? 'stale-token' : 'fresh-token');
        return;
      }
      const authorization = _req.headers.authorization ?? '';
      authorizations.push(authorization);
      if (authorization === 'Bearer stale-token') {
        writeJson(res, 401, invalidTokenBody);
        return;
      }
      writeJson(res, 200, { offset: 8 });
    });

    try {
      const client = createProbe(`${server.url}/oauth`);
      await expect(client.read(`${server.url}/v2/state/ledger-end`)).resolves.toEqual({ offset: 8 });
      expect(tokenRequests).toBe(2);
      expect(authorizations).toEqual(['Bearer stale-token', 'Bearer fresh-token']);
    } finally {
      await server.close();
    }
  });

  it('surfaces the ledger ApiError when the refreshed token is also rejected', async () => {
    let tokenRequests = 0;
    let ledgerRequests = 0;
    const server = await startServer((_req, res) => {
      if ((_req.url ?? '').startsWith('/oauth')) {
        tokenRequests += 1;
        writeToken(res, tokenRequests === 1 ? 'stale-token' : 'fresh-token');
        return;
      }
      ledgerRequests += 1;
      writeJson(res, 401, invalidTokenBody);
    });

    try {
      const client = createProbe(`${server.url}/oauth`);
      let failure: unknown;
      try {
        await client.read(`${server.url}/v2/state/ledger-end`);
      } catch (error) {
        failure = error;
      }

      expect(failure).toBeInstanceOf(ApiError);
      const apiError = failure as ApiError;
      expect(apiError.status).toBe(401);
      expect(apiError.message).toContain('HTTP 401: NA');
      expect(apiError.message).toContain('ledger_api_error=invalid token');
      expect(tokenRequests).toBe(2);
      expect(ledgerRequests).toBe(2);
    } finally {
      await server.close();
    }
  });

  it('does not refresh or retry HTTP 403', async () => {
    let tokenRequests = 0;
    let ledgerRequests = 0;
    const server = await startServer((_req, res) => {
      if ((_req.url ?? '').startsWith('/oauth')) {
        tokenRequests += 1;
        writeToken(res, 'stale-token');
        return;
      }
      ledgerRequests += 1;
      writeJson(res, 403, { code: 'FORBIDDEN' });
    });

    try {
      const client = createProbe(`${server.url}/oauth`);
      await expect(client.read(`${server.url}/v2/state/ledger-end`)).rejects.toMatchObject({
        name: 'ApiError',
        status: 403,
      });
      expect(tokenRequests).toBe(1);
      expect(ledgerRequests).toBe(1);
    } finally {
      await server.close();
    }
  });

  it('leaves a request without a bearer token unchanged when the ledger returns HTTP 401', async () => {
    let tokenRequests = 0;
    let ledgerRequests = 0;
    const server = await startServer((_req, res) => {
      if ((_req.url ?? '').startsWith('/oauth')) {
        tokenRequests += 1;
        writeToken(res, 'stale-token');
        return;
      }
      ledgerRequests += 1;
      expect(_req.headers.authorization).toBeUndefined();
      writeJson(res, 401, invalidTokenBody);
    });

    try {
      const client = createProbe(`${server.url}/oauth`);
      await expect(client.readUnauthenticated(`${server.url}/v2/state/ledger-end`)).rejects.toBeInstanceOf(ApiError);
      expect(tokenRequests).toBe(0);
      expect(ledgerRequests).toBe(1);
    } finally {
      await server.close();
    }
  });

  it('shares one token refresh when concurrent ledger calls are rejected together', async () => {
    let tokenRequests = 0;
    let ledger401s = 0;
    let releaseRefresh: () => void = () => undefined;
    const refreshHeld = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const server = await startServer((req, res) => {
      if ((req.url ?? '').startsWith('/oauth')) {
        tokenRequests += 1;
        if (tokenRequests === 1) {
          writeToken(res, 'stale-token');
          return;
        }
        void refreshHeld.then(() => {
          writeToken(res, 'fresh-token');
        });
        return;
      }
      if (req.headers.authorization === 'Bearer stale-token') {
        ledger401s += 1;
        writeJson(res, 401, invalidTokenBody);
        return;
      }
      writeJson(res, 200, { offset: 11 });
    });

    try {
      const client = createProbe(`${server.url}/oauth`);
      const ledgerUrl = `${server.url}/v2/state/ledger-end`;
      const first = client.read(ledgerUrl);
      const second = client.read(ledgerUrl);

      const deadline = Date.now() + 2_000;
      while (ledger401s < 2 || tokenRequests < 2) {
        if (Date.now() > deadline) {
          throw new Error(`timed out waiting for both 401s (tokenRequests=${tokenRequests}, ledger401s=${ledger401s})`);
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
      await new Promise((resolve) => setImmediate(resolve));
      expect(tokenRequests).toBe(2);

      releaseRefresh();
      await expect(Promise.all([first, second])).resolves.toEqual([{ offset: 11 }, { offset: 11 }]);
      expect(tokenRequests).toBe(2);
    } finally {
      releaseRefresh();
      await server.close();
    }
  });

  it('replays a rejected mutation once', async () => {
    let tokenRequests = 0;
    const bodies: string[] = [];
    const server = await startServer((req, res) => {
      void (async (): Promise<void> => {
        if ((req.url ?? '').startsWith('/oauth')) {
          tokenRequests += 1;
          writeToken(res, tokenRequests === 1 ? 'stale-token' : 'fresh-token');
          return;
        }
        const body = await readBody(req);
        bodies.push(body);
        if (req.headers.authorization === 'Bearer stale-token') {
          writeJson(res, 401, invalidTokenBody);
          return;
        }
        writeJson(res, 200, { ok: true });
      })();
    });

    try {
      const client = createProbe(`${server.url}/oauth`);
      await expect(client.mutate(`${server.url}/v2/commands/submit-and-wait`, { commandId: 'cmd-1' })).resolves.toEqual(
        { ok: true }
      );
      expect(bodies).toEqual(['{"commandId":"cmd-1"}', '{"commandId":"cmd-1"}']);
      expect(tokenRequests).toBe(2);
    } finally {
      await server.close();
    }
  });

  it('reports an ApiError when a mutation is rejected again after refresh', async () => {
    const server = await startServer((req, res) => {
      if ((req.url ?? '').startsWith('/oauth')) {
        writeToken(res, 'token');
        return;
      }
      writeJson(res, 401, invalidTokenBody);
    });

    try {
      const client = createProbe(`${server.url}/oauth`);
      let failure: unknown;
      try {
        await client.mutate(`${server.url}/v2/commands/submit-and-wait`, { commandId: 'cmd-1' });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(ApiError);
      expect(failure).not.toBeInstanceOf(UnknownMutationOutcomeError);
    } finally {
      await server.close();
    }
  });

  it('surfaces the token-endpoint error when refresh itself is refused', async () => {
    let tokenRequests = 0;
    let ledgerRequests = 0;
    const server = await startServer((_req, res) => {
      if ((_req.url ?? '').startsWith('/oauth')) {
        tokenRequests += 1;
        if (tokenRequests === 1) {
          writeToken(res, 'stale-token');
          return;
        }
        writeJson(res, 401, { error: 'invalid_grant' });
        return;
      }
      ledgerRequests += 1;
      writeJson(res, 401, invalidTokenBody);
    });

    try {
      const client = createProbe(`${server.url}/oauth`);
      await expect(client.read(`${server.url}/v2/state/ledger-end`)).rejects.toMatchObject({
        name: 'HttpError',
      });
      expect(tokenRequests).toBe(2);
      expect(ledgerRequests).toBe(1);
    } finally {
      await server.close();
    }
  });

  it('does not replay a mutation when HTTP 401 follows a redirect, and drops the rejected token', async () => {
    let posts = 0;
    let tokenRequests = 0;
    const server = await startServer((req, res) => {
      const url = req.url ?? '';
      if (url.startsWith('/oauth')) {
        tokenRequests += 1;
        writeToken(res, `token-${tokenRequests}`);
        return;
      }
      if (req.method === 'POST' && url.startsWith('/mutate')) {
        posts += 1;
        res.writeHead(303, { Location: '/after' });
        res.end();
        return;
      }
      writeJson(res, 401, invalidTokenBody);
    });

    try {
      const client = createProbe(`${server.url}/oauth`);
      await expect(client.mutate(`${server.url}/mutate`, { commandId: 'cmd-1' })).rejects.toBeInstanceOf(
        UnknownMutationOutcomeError
      );
      expect(posts).toBe(1);
      expect(tokenRequests).toBe(1);
      await expect(client.authenticate()).resolves.toBe('token-2');
      expect(tokenRequests).toBe(2);
    } finally {
      await server.close();
    }
  });

  it('refreshes and replays a semantic POST read when HTTP 401 follows a redirect', async () => {
    let posts = 0;
    let tokenRequests = 0;
    const server = await startServer((req, res) => {
      const url = req.url ?? '';
      if (url.startsWith('/oauth')) {
        tokenRequests += 1;
        writeToken(res, tokenRequests === 1 ? 'stale-token' : 'fresh-token');
        return;
      }
      if (req.method === 'POST' && url.startsWith('/read')) {
        posts += 1;
        if (posts === 1) {
          res.writeHead(303, { Location: '/after' });
          res.end();
          return;
        }
        writeJson(res, 200, { ok: true });
        return;
      }
      writeJson(res, 401, invalidTokenBody);
    });

    try {
      const client = createProbe(`${server.url}/oauth`);
      await expect(client.postRead(`${server.url}/read`, { contractId: 'contract-1' })).resolves.toEqual({ ok: true });
      expect(posts).toBe(2);
      expect(tokenRequests).toBe(2);
    } finally {
      await server.close();
    }
  });

  it('does not refresh when a cross-origin redirect strips the bearer token before HTTP 401', async () => {
    const other = http.createServer((_req, res) => {
      writeJson(res, 401, invalidTokenBody);
    });
    await new Promise<void>((resolve) => {
      other.listen(0, '127.0.0.1', resolve);
    });
    const otherAddress = other.address() as AddressInfo;
    let tokenRequests = 0;
    const server = await startServer((req, res) => {
      const url = req.url ?? '';
      if (url.startsWith('/oauth')) {
        tokenRequests += 1;
        writeToken(res, 'stale-token');
        return;
      }
      res.writeHead(302, { Location: `http://127.0.0.1:${otherAddress.port}/next` });
      res.end();
    });

    try {
      const client = createProbe(`${server.url}/oauth`);
      await expect(client.read(`${server.url}/v2/state/ledger-end`)).rejects.toBeInstanceOf(ApiError);
      expect(tokenRequests).toBe(1);
      await expect(client.authenticate()).resolves.toBe('stale-token');
      expect(tokenRequests).toBe(1);
    } finally {
      await server.close();
      await new Promise<void>((resolve) => {
        other.closeAllConnections();
        other.close(() => {
          resolve();
        });
      });
    }
  });

  it('bounds token recovery by the per-request timeout', async () => {
    let tokenRequests = 0;
    const server = await startServer((_req, res) => {
      if ((_req.url ?? '').startsWith('/oauth')) {
        tokenRequests += 1;
        if (tokenRequests === 1) {
          writeToken(res, 'stale-token');
          return;
        }
        return;
      }
      writeJson(res, 401, invalidTokenBody);
    });

    try {
      const client = createProbe(`${server.url}/oauth`, 200);
      const started = Date.now();
      await expect(client.readTimed(`${server.url}/v2/state/ledger-end`, 50)).rejects.toBeInstanceOf(TimeoutError);
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      await server.close();
      // Let the aborted token request reject so its timeout handle is cleared before the worker exits.
      await new Promise((resolve) => setImmediate(resolve));
    }
  });

  it('drops a bearer token that was rejected again so the next authenticate fetches', async () => {
    let tokenRequests = 0;
    const server = await startServer((_req, res) => {
      if ((_req.url ?? '').startsWith('/oauth')) {
        tokenRequests += 1;
        writeToken(res, tokenRequests === 1 ? 'stale-token' : `token-${tokenRequests}`);
        return;
      }
      writeJson(res, 401, invalidTokenBody);
    });

    try {
      const client = createProbe(`${server.url}/oauth`);
      await expect(client.read(`${server.url}/v2/state/ledger-end`)).rejects.toBeInstanceOf(ApiError);
      expect(tokenRequests).toBe(2);
      await expect(client.authenticate()).resolves.toBe('token-3');
      expect(tokenRequests).toBe(3);
    } finally {
      await server.close();
    }
  });
});
