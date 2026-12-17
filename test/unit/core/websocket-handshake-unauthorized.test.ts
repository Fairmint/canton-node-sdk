import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { type BaseClient } from '../../../src/core/BaseClient';
import { WebSocketClient } from '../../../src/core/ws/WebSocketClient';

/** Answers a WebSocket upgrade with a non-101 status. `ws` must still abort the handshake: error, then close. */
async function startRejectingServer(status: number): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer();
  server.on('upgrade', (_req, socket: Duplex) => {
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
    close: async () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}

function clientFor(url: string, token: string, refreshRejectedToken: jest.Mock): BaseClient {
  return {
    getApiUrl: () => url,
    authenticate: jest.fn().mockResolvedValue(token),
    refreshRejectedToken,
    getTokenIssuedAt: () => null,
    getTokenExpiryTime: () => null,
    getLogger: () => undefined,
  } as unknown as BaseClient;
}

describe('WebSocket handshake rejection', () => {
  it('aborts a 401 handshake and refreshes the rejected bearer token', async () => {
    const server = await startRejectingServer(401);
    const refreshRejectedToken = jest.fn().mockResolvedValue('fresh-token');
    const errors: Error[] = [];
    const closes: number[] = [];
    let markDone: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      markDone = resolve;
    });

    try {
      await new WebSocketClient(clientFor(server.url, 'stale-token', refreshRejectedToken)).connect(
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

      expect(errors.map((error) => error.message)).toEqual(['Unexpected server response: 401']);
      expect(closes).toEqual([1006]);
      expect(refreshRejectedToken).toHaveBeenCalledTimes(1);
      expect(refreshRejectedToken).toHaveBeenCalledWith('stale-token');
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
});
