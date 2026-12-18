import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { AuthenticationManager } from '../../../src/core/auth/AuthenticationManager';
import { type BaseClient } from '../../../src/core/BaseClient';
import { WebSocketClient } from '../../../src/core/ws/WebSocketClient';

/** Answers a WebSocket upgrade with a non-101 status. `ws` must still abort the handshake: error, then close. */
async function startRejectingServer(
  status: number
): Promise<{ url: string; upgrades: () => number; close: () => Promise<void> }> {
  let upgrades = 0;
  const server = http.createServer();
  server.on('upgrade', (_req, socket: Duplex) => {
    upgrades += 1;
    const reason = status === 401 ? 'Unauthorized' : 'Forbidden';
    const body = status === 401 ? 'invalid token' : 'forbidden';
    socket.write(
      `HTTP/1.1 ${status} ${reason}\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`
    );
    socket.end();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    upgrades: () => upgrades,
    close: async () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}

function clientFor(
  url: string,
  token: string,
  refreshRejectedToken: jest.Mock,
  invalidateRejectedToken: jest.Mock = jest.fn()
): BaseClient {
  return {
    getApiUrl: () => url,
    authenticate: jest.fn().mockResolvedValue(token),
    refreshRejectedToken,
    invalidateRejectedToken,
    getTokenIssuedAt: () => null,
    getTokenExpiryTime: () => null,
    getLogger: () => undefined,
  } as unknown as BaseClient;
}

describe('WebSocket handshake rejection', () => {
  it('retries a 401 handshake once and reports the second rejection', async () => {
    const server = await startRejectingServer(401);
    const refreshRejectedToken = jest.fn().mockResolvedValue('fresh-token');
    const invalidateRejectedToken = jest.fn();
    const errors: Error[] = [];
    const closes: number[] = [];
    let markDone: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      markDone = resolve;
    });

    try {
      await new WebSocketClient(
        clientFor(server.url, 'stale-token', refreshRejectedToken, invalidateRejectedToken)
      ).connect(
        '/v2/updates',
        { beginExclusive: 0 },
        {
          onMessage: () => undefined,
          onError: (error) => {
            errors.push(error);
          },
          onClose: (code) => {
            closes.push(code);
            markDone();
          },
        }
      );
      await done;

      expect(server.upgrades()).toBe(2);
      expect(errors.map((error) => error.message)).toEqual(['Unexpected server response: 401']);
      expect(closes).toEqual([1006]);
      expect(refreshRejectedToken).toHaveBeenCalledTimes(1);
      expect(refreshRejectedToken).toHaveBeenCalledWith('stale-token');
      expect(invalidateRejectedToken).toHaveBeenCalledWith('fresh-token');
    } finally {
      await server.close();
    }
  });

  it('aborts a 403 handshake without refreshing the bearer token', async () => {
    const server = await startRejectingServer(403);
    const refreshRejectedToken = jest.fn().mockResolvedValue('fresh-token');
    const errors: string[] = [];
    let markDone: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      markDone = resolve;
    });

    try {
      await new WebSocketClient(clientFor(server.url, 'stale-token', refreshRejectedToken)).connect(
        '/v2/updates',
        {},
        {
          onMessage: () => undefined,
          onError: (error) => {
            errors.push(error.message);
          },
          onClose: () => {
            markDone();
          },
        }
      );
      await done;

      expect(errors).toEqual(['Unexpected server response: 403']);
      expect(refreshRejectedToken).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it('joins one refresh and retries the handshake with the replacement token', async () => {
    let tokenRequests = 0;
    let releaseRefresh: () => void = () => undefined;
    const refreshHeld = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const upgradeAuthorization: string[] = [];
    const server = http.createServer((_req, res) => {
      tokenRequests += 1;
      const token = tokenRequests === 1 ? 'stale-token' : 'fresh-token';
      const body = JSON.stringify({ access_token: token, token_type: 'Bearer', expires_in: 3600 });
      if (tokenRequests === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(body);
        return;
      }
      void refreshHeld.then(() => {
        if (res.writableEnded) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(body);
      });
    });
    server.on('upgrade', (req, socket: Duplex) => {
      const header = req.headers.authorization;
      upgradeAuthorization.push(typeof header === 'string' ? header : '');
      socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      socket.end();
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${address.port}`;
    const manager = new AuthenticationManager(`${url}/oauth`, {
      grantType: 'client_credentials',
      clientId: 'client',
      clientSecret: 'secret',
    });
    const invalidate = jest.spyOn(manager, 'invalidateRejectedToken');
    const ledger = {
      getApiUrl: () => url,
      authenticate: async (signal?: AbortSignal): Promise<string> => manager.authenticate(5_000, signal),
      refreshRejectedToken: async (rejectedToken: string, signal?: AbortSignal): Promise<string> =>
        manager.refreshAfterUnauthorized(rejectedToken, 5_000, signal),
      invalidateRejectedToken: (rejectedToken: string): void => {
        manager.invalidateRejectedToken(rejectedToken);
      },
      getTokenIssuedAt: () => manager.getTokenIssuedAt(),
      getTokenExpiryTime: () => manager.getTokenExpiryTime(),
      getLogger: () => undefined,
    } as unknown as BaseClient;

    const errors: string[] = [];
    let markFailed: () => void = () => undefined;
    const failed = new Promise<void>((resolve) => {
      markFailed = resolve;
    });

    try {
      await expect(manager.authenticate(5_000)).resolves.toBe('stale-token');
      await new WebSocketClient(ledger).connect(
        '/v2/updates',
        {},
        {
          onMessage: () => undefined,
          onError: (error) => {
            errors.push(error.message);
            markFailed();
          },
        }
      );
      const deadline = Date.now() + 2_000;
      while (tokenRequests < 2 || upgradeAuthorization.length < 1) {
        if (Date.now() > deadline) {
          throw new Error(
            `timed out waiting for the handshake refresh (tokenRequests=${tokenRequests}, upgrades=${upgradeAuthorization.length})`
          );
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(upgradeAuthorization).toEqual(['Bearer stale-token']);
      const joined = ledger.authenticate();
      let settled: string | undefined;
      void joined.then((value) => {
        settled = value;
      });
      await new Promise((resolve) => setImmediate(resolve));
      // The rejected token is already cleared. A cache hit would have resolved to it by now.
      expect(settled).toBeUndefined();
      releaseRefresh();
      await expect(joined).resolves.toBe('fresh-token');
      await failed;
      expect(upgradeAuthorization).toEqual(['Bearer stale-token', 'Bearer fresh-token']);
      expect(errors).toEqual(['Unexpected server response: 401']);
      expect(invalidate).toHaveBeenCalledWith('fresh-token');
      expect(tokenRequests).toBe(2);
    } finally {
      releaseRefresh();
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      });
    }
  });
});
