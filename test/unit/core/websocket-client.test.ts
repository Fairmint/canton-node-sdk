import type { EventEmitter } from 'node:events';
import { type BaseClient } from '../../../src/core/BaseClient';
import { TimeoutError, WebSocketIdleTimeoutError } from '../../../src/core/errors';
import { WebSocketClient } from '../../../src/core/ws/WebSocketClient';

jest.mock('ws', () => {
  const { EventEmitter: MockEventEmitter } = jest.requireActual<typeof import('node:events')>('node:events');
  const mockSockets: unknown[] = [];

  class MockWebSocket extends MockEventEmitter {
    public static readonly CONNECTING = 0;
    public static readonly OPEN = 1;
    public static readonly CLOSED = 3;
    public readonly close = jest.fn();
    public readonly send = jest.fn();
    public readonly pause = jest.fn();
    public readonly resume = jest.fn();
    public readyState = MockWebSocket.OPEN;
    public authorization: string | undefined;

    public constructor(...args: unknown[]) {
      super();
      const options = args[2];
      let authorization: string | undefined;
      if (typeof options === 'object' && options !== null && 'headers' in options) {
        const { headers } = options;
        if (typeof headers === 'object' && headers !== null && 'Authorization' in headers) {
          const value = headers.Authorization;
          if (typeof value === 'string') authorization = value;
        }
      }
      this.authorization = authorization;
      mockSockets.push(this);
    }
  }

  return {
    __esModule: true,
    default: MockWebSocket,
    mockSockets,
  };
});

type MockSocket = EventEmitter & {
  readonly close: jest.Mock;
  readonly send: jest.Mock;
  readonly pause: jest.Mock;
  readonly resume: jest.Mock;
  readyState: number;
  authorization: string | undefined;
};

const { mockSockets } = jest.requireMock<{ mockSockets: MockSocket[] }>('ws');

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return {
    promise,
    resolve: () => resolve?.(),
  };
}

describe('WebSocketClient', () => {
  beforeEach(() => {
    mockSockets.length = 0;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('dispatches the final message before a close while message logging is pending', async () => {
    const messageLog = deferred();
    const logRequestResponse = jest.fn(async (_url: string, request: { event?: string }): Promise<void> => {
      if (request.event === 'message') {
        await messageLog.promise;
      }
    });
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('token'),
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => ({ logRequestResponse }),
    } as unknown as BaseClient;
    const onMessage = jest.fn();
    const onClose = jest.fn();

    await new WebSocketClient(client).connect(
      '/v2/state/active-contracts',
      { activeAtOffset: 42 },
      { onMessage, onClose }
    );
    const socket = mockSockets[0];
    if (!socket) throw new Error('Expected WebSocketClient to construct one socket.');

    socket.emit('message', Buffer.from(JSON.stringify({ contractEntry: { JsActiveContract: {} } })));
    socket.emit('close', 1000, Buffer.from('snapshot complete'));
    await new Promise((resolve) => setImmediate(resolve));

    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onMessage.mock.invocationCallOrder[0]).toBeLessThan(onClose.mock.invocationCallOrder[0] ?? 0);

    messageLog.resolve();
  });

  it('does not let logging failures interrupt the stream lifecycle', async () => {
    const loggerError = jest.fn();
    const logRequestResponse = jest.fn().mockRejectedValue(new Error('logger unavailable'));
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('token'),
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => ({ logRequestResponse, error: loggerError }),
    } as unknown as BaseClient;
    const onMessage = jest.fn();
    const onError = jest.fn();
    const onClose = jest.fn();

    await new WebSocketClient(client).connect(
      '/v2/state/active-contracts',
      { activeAtOffset: 42 },
      { onMessage, onError, onClose }
    );
    const socket = mockSockets[0];
    if (!socket) throw new Error('Expected WebSocketClient to construct one socket.');

    socket.emit('message', Buffer.from(JSON.stringify({ contractEntry: { JsActiveContract: {} } })));
    socket.emit('close', 1000, Buffer.from('snapshot complete'));
    await new Promise((resolve) => setImmediate(resolve));

    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(socket.close).not.toHaveBeenCalled();
    for (const event of ['connect', 'message', 'close']) {
      expect(loggerError).toHaveBeenCalledWith('WebSocket request/response logging failed', {
        event,
        error: 'logger unavailable',
      });
    }
  });

  it('does not let a never-settling logger block connection or lifecycle callbacks', async () => {
    const logRequestResponse = jest.fn(async (): Promise<void> => {
      await new Promise<void>(() => undefined);
    });
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('token'),
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => ({ logRequestResponse }),
    } as unknown as BaseClient;
    const onOpen = jest.fn();
    const onMessage = jest.fn();
    const onClose = jest.fn();
    let subscription: Awaited<ReturnType<WebSocketClient['connect']>> | undefined;

    void new WebSocketClient(client)
      .connect('/v2/state/active-contracts', { activeAtOffset: 42 }, { onOpen, onMessage, onClose })
      .then((result) => {
        subscription = result;
      });
    await new Promise((resolve) => setImmediate(resolve));

    expect(subscription).toBeDefined();
    const socket = mockSockets[0];
    if (!socket) throw new Error('Expected WebSocketClient to construct one socket.');

    socket.emit('open');
    socket.emit('message', Buffer.from(JSON.stringify({ contractEntry: { JsActiveContract: {} } })));
    socket.emit('close', 1000, Buffer.from('snapshot complete'));
    await new Promise((resolve) => setImmediate(resolve));

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(socket.close).not.toHaveBeenCalled();
  });

  it('reports an open handler failure without labeling it a send failure', async () => {
    const logRequestResponse = jest.fn().mockResolvedValue(undefined);
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('token'),
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => ({ logRequestResponse }),
    } as unknown as BaseClient;
    const handlerError = new Error('open callback failed');
    const onOpen = jest.fn(async (): Promise<void> => {
      await Promise.resolve();
      throw handlerError;
    });
    const onError = jest.fn();

    await new WebSocketClient(client).connect(
      '/v2/state/active-contracts',
      { activeAtOffset: 42 },
      { onOpen, onMessage: jest.fn(), onError }
    );
    const socket = mockSockets[0];
    if (!socket) throw new Error('Expected WebSocketClient to construct one socket.');

    socket.emit('open');
    await new Promise((resolve) => setImmediate(resolve));

    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ activeAtOffset: 42 }));
    expect(onError).toHaveBeenCalledWith(handlerError);
    expect(socket.close).toHaveBeenCalledWith(1011, 'Open handler failed');
    expect(logRequestResponse).toHaveBeenCalledWith(
      'wss://ledger.example/v2/state/active-contracts',
      expect.objectContaining({ event: 'open_handler_error' }),
      { error: 'open callback failed' }
    );
    expect(logRequestResponse).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ event: 'send_error' }),
      expect.anything()
    );
  });

  it('closes after invalid JSON even when the error handler throws', async () => {
    const logRequestResponse = jest.fn().mockResolvedValue(undefined);
    const loggerError = jest.fn();
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('token'),
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => ({ logRequestResponse, error: loggerError }),
    } as unknown as BaseClient;
    const onError = jest.fn(async (): Promise<void> => {
      await Promise.resolve();
      throw new Error('error callback failed');
    });

    await new WebSocketClient(client).connect(
      '/v2/state/active-contracts',
      { activeAtOffset: 42 },
      { onMessage: jest.fn(), onError }
    );
    const socket = mockSockets[0];
    if (!socket) throw new Error('Expected WebSocketClient to construct one socket.');

    socket.emit('message', Buffer.from('{invalid json'));
    await new Promise((resolve) => setImmediate(resolve));

    expect(onError).toHaveBeenCalledTimes(1);
    expect(socket.close).toHaveBeenCalledWith(1003, 'Invalid JSON received');
    expect(logRequestResponse).toHaveBeenCalledWith(
      'wss://ledger.example/v2/state/active-contracts',
      expect.objectContaining({ event: 'parse_error' }),
      expect.objectContaining({ raw: '{invalid json' })
    );
    expect(loggerError).toHaveBeenCalledWith('WebSocket onError handler failed', {
      error: 'error callback failed',
      originalError: expect.any(String),
    });
  });

  it('reports a message handler failure without labeling it invalid JSON', async () => {
    const logRequestResponse = jest.fn().mockResolvedValue(undefined);
    const loggerError = jest.fn();
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('token'),
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => ({ logRequestResponse, error: loggerError }),
    } as unknown as BaseClient;
    const handlerError = new Error('consumer failed');
    const onMessage = jest.fn(async (): Promise<void> => {
      await Promise.resolve();
      throw handlerError;
    });
    const onError = jest.fn(async (): Promise<void> => {
      await Promise.resolve();
      throw new Error('error callback failed');
    });
    const onClose = jest.fn();

    await new WebSocketClient(client).connect(
      '/v2/state/active-contracts',
      { activeAtOffset: 42 },
      { onMessage, onError, onClose }
    );
    const socket = mockSockets[0];
    if (!socket) throw new Error('Expected WebSocketClient to construct one socket.');

    socket.emit('message', Buffer.from(JSON.stringify({ contractEntry: { JsActiveContract: {} } })));
    socket.emit('close', 1000, Buffer.from('server closed'));
    await new Promise((resolve) => setImmediate(resolve));

    expect(onError).toHaveBeenCalledWith(handlerError);
    expect(socket.close).toHaveBeenCalledWith(1011, 'Message handler failed');
    expect(logRequestResponse).toHaveBeenCalledWith(
      'wss://ledger.example/v2/state/active-contracts',
      expect.objectContaining({ event: 'message_handler_error' }),
      { error: 'consumer failed' }
    );
    expect(logRequestResponse).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ event: 'parse_error' }),
      expect.anything()
    );
    expect(loggerError).toHaveBeenCalledWith('WebSocket onError handler failed', {
      error: 'error callback failed',
      originalError: 'consumer failed',
    });
    expect(onClose).toHaveBeenCalledWith(1000, 'server closed');
    expect(onError.mock.invocationCallOrder[0]).toBeLessThan(onClose.mock.invocationCallOrder[0] ?? 0);
  });

  it('waits for every in-flight message callback before delivering close', async () => {
    const firstMessage = deferred();
    const secondMessage = deferred();
    const logRequestResponse = jest.fn().mockResolvedValue(undefined);
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('token'),
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => ({ logRequestResponse }),
    } as unknown as BaseClient;
    const onMessage = jest
      .fn<Promise<void>, [unknown]>()
      .mockImplementationOnce(async () => firstMessage.promise)
      .mockImplementationOnce(async () => secondMessage.promise);
    const onClose = jest.fn();

    await new WebSocketClient(client).connect(
      '/v2/state/active-contracts',
      { activeAtOffset: 42 },
      { onMessage, onClose }
    );
    const socket = mockSockets[0];
    if (!socket) throw new Error('Expected WebSocketClient to construct one socket.');

    socket.emit('message', Buffer.from(JSON.stringify({ contractEntry: { id: 1 } })));
    socket.emit('message', Buffer.from(JSON.stringify({ contractEntry: { id: 2 } })));
    socket.emit('close', 1000, Buffer.from('snapshot complete'));
    await new Promise((resolve) => setImmediate(resolve));

    expect(onClose).not.toHaveBeenCalled();
    firstMessage.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(onClose).not.toHaveBeenCalled();

    secondMessage.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(onClose).toHaveBeenCalledWith(1000, 'snapshot complete');
  });

  it('still closes for token refresh when async refresh callbacks reject', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-07-10T04:00:00.000Z'));
    const now = Date.now();
    const logRequestResponse = jest.fn().mockResolvedValue(undefined);
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('token'),
      getTokenIssuedAt: () => now - 120_000,
      getTokenExpiryTime: () => now - 60_000,
      getLogger: () => ({ logRequestResponse }),
    } as unknown as BaseClient;
    const expiringError = new Error('expiring callback failed');
    const refreshError = new Error('refresh callback failed');
    const onTokenExpiring = jest.fn(async (): Promise<void> => {
      await Promise.resolve();
      throw expiringError;
    });
    const onTokenRefreshNeeded = jest.fn(async (): Promise<void> => {
      await Promise.resolve();
      throw refreshError;
    });
    const onError = jest.fn();

    await new WebSocketClient(client).connect(
      '/v2/state/active-contracts',
      { activeAtOffset: 42 },
      { onMessage: jest.fn(), onError },
      { onTokenExpiring, onTokenRefreshNeeded }
    );
    const socket = mockSockets[0];
    if (!socket) throw new Error('Expected WebSocketClient to construct one socket.');

    await jest.runOnlyPendingTimersAsync();

    expect(onTokenExpiring).toHaveBeenCalledTimes(1);
    expect(onTokenRefreshNeeded).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expiringError);
    expect(onError).toHaveBeenCalledWith(refreshError);
    expect(socket.close).toHaveBeenCalledWith(4000, 'Token refresh required');
    expect(logRequestResponse).toHaveBeenCalledWith(
      'wss://ledger.example/v2/state/active-contracts',
      expect.objectContaining({ event: 'token_expiring_handler_error' }),
      { error: 'expiring callback failed' }
    );
    expect(logRequestResponse).toHaveBeenCalledWith(
      'wss://ledger.example/v2/state/active-contracts',
      expect.objectContaining({ event: 'token_refresh_handler_error' }),
      { error: 'refresh callback failed' }
    );
  });

  it('does not let a pending token-expiring callback block refresh close', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-07-10T04:00:00.000Z'));
    const now = Date.now();
    const logRequestResponse = jest.fn().mockResolvedValue(undefined);
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('token'),
      getTokenIssuedAt: () => now - 120_000,
      getTokenExpiryTime: () => now - 60_000,
      getLogger: () => ({ logRequestResponse }),
    } as unknown as BaseClient;
    const onTokenExpiring = jest.fn(async (): Promise<void> => new Promise<void>(() => undefined));
    const onTokenRefreshNeeded = jest.fn().mockResolvedValue(undefined);

    await new WebSocketClient(client).connect(
      '/v2/state/active-contracts',
      { activeAtOffset: 42 },
      { onMessage: jest.fn() },
      { onTokenExpiring, onTokenRefreshNeeded }
    );
    const socket = mockSockets[0];
    if (!socket) throw new Error('Expected WebSocketClient to construct one socket.');

    await jest.runOnlyPendingTimersAsync();

    expect(onTokenExpiring).toHaveBeenCalledTimes(1);
    expect(onTokenRefreshNeeded).toHaveBeenCalledTimes(1);
    expect(socket.close).toHaveBeenCalledWith(4000, 'Token refresh required');
  });

  it('closes a socket that goes silent after the handshake when an idle timeout is set', async () => {
    jest.useFakeTimers();
    const logRequestResponse = jest.fn().mockResolvedValue(undefined);
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('token'),
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => ({ logRequestResponse }),
    } as unknown as BaseClient;
    const onError = jest.fn();

    await new WebSocketClient(client).connect(
      '/v2/state/active-contracts',
      { activeAtOffset: 42 },
      { onMessage: jest.fn(), onError },
      { idleTimeoutMs: 30_000 }
    );
    const socket = mockSockets[0];
    if (!socket) throw new Error('Expected WebSocketClient to construct one socket.');

    socket.emit('open');
    await jest.advanceTimersByTimeAsync(29_000);
    expect(socket.close).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(2_000);

    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'WebSocket idle timeout: no message received for 30000ms' })
    );
    const [[error]] = onError.mock.calls as [[unknown]];
    expect(error).toBeInstanceOf(WebSocketIdleTimeoutError);
    expect(error).toBeInstanceOf(TimeoutError);
    expect(error).toMatchObject({ idleTimeoutMs: 30_000 });
    expect(socket.close).toHaveBeenCalledWith(4008, 'WebSocket idle timeout');
  });

  it('does not reopen after an idle timeout when a redacted frame arrives late', async () => {
    jest.useFakeTimers();
    const refreshRejectedToken = jest.fn().mockResolvedValue('fresh-token');
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('stale-token'),
      refreshRejectedToken,
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => undefined,
    } as unknown as BaseClient;
    const onMessage = jest.fn();
    const onError = jest.fn();

    await new WebSocketClient(client).connect(
      '/v2/state/active-contracts',
      { activeAtOffset: 42 },
      { onMessage, onError },
      { idleTimeoutMs: 30_000 }
    );
    const socket = mockSockets[0];
    if (!socket) throw new Error('Expected WebSocketClient to construct one socket.');

    socket.emit('open');
    await jest.advanceTimersByTimeAsync(30_000);
    socket.emit('message', Buffer.from(JSON.stringify(redactedFrame(16))));
    await jest.advanceTimersByTimeAsync(0);

    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'WebSocket idle timeout: no message received for 30000ms' })
    );
    expect(onMessage).not.toHaveBeenCalled();
    expect(refreshRejectedToken).not.toHaveBeenCalled();
    expect(mockSockets).toHaveLength(1);
  });

  it('restarts the idle timeout on every inbound message', async () => {
    jest.useFakeTimers();
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('token'),
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => undefined,
    } as unknown as BaseClient;
    const onError = jest.fn();

    await new WebSocketClient(client).connect(
      '/v2/state/active-contracts',
      { activeAtOffset: 42 },
      { onMessage: jest.fn(), onError },
      { idleTimeoutMs: 30_000 }
    );
    const socket = mockSockets[0];
    if (!socket) throw new Error('Expected WebSocketClient to construct one socket.');

    socket.emit('open');
    for (let tick = 0; tick < 5; tick += 1) {
      await jest.advanceTimersByTimeAsync(20_000);
      socket.emit('message', Buffer.from(JSON.stringify({ contractEntry: { JsActiveContract: {} } })));
    }

    expect(onError).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
  });

  it('stops reading and the idle timeout while paused, and restarts both on resume', async () => {
    jest.useFakeTimers();
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('token'),
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => undefined,
    } as unknown as BaseClient;
    const onMessage = jest.fn();
    const onError = jest.fn();

    const subscription = await new WebSocketClient(client).connect(
      '/v2/state/active-contracts',
      { activeAtOffset: 42 },
      { onMessage, onError },
      { idleTimeoutMs: 30_000 }
    );
    const socket = mockSockets[0];
    if (!socket) throw new Error('Expected WebSocketClient to construct one socket.');

    socket.emit('open');
    subscription.pause?.();
    subscription.pause?.();
    expect(socket.pause).toHaveBeenCalledTimes(1);

    // A frame the socket had already read is still delivered, but does not restart the watchdog.
    socket.emit('message', Buffer.from(JSON.stringify({ contractEntry: { JsActiveContract: {} } })));
    await jest.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();

    subscription.resume?.();
    subscription.resume?.();
    expect(socket.resume).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(29_000);
    expect(socket.close).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(2_000);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'WebSocket idle timeout: no message received for 30000ms' })
    );
    expect(socket.close).toHaveBeenCalledWith(4008, 'WebSocket idle timeout');
  });

  it('does not pause a socket that is not open', async () => {
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('token'),
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => undefined,
    } as unknown as BaseClient;

    const subscription = await new WebSocketClient(client).connect(
      '/v2/state/active-contracts',
      { activeAtOffset: 42 },
      { onMessage: jest.fn() }
    );
    const socket = mockSockets[0];
    if (!socket) throw new Error('Expected WebSocketClient to construct one socket.');

    socket.readyState = 0;
    subscription.pause?.();
    subscription.resume?.();

    expect(socket.pause).not.toHaveBeenCalled();
    expect(socket.resume).not.toHaveBeenCalled();
  });

  it('resumes a paused socket before closing it so the close handshake can complete', async () => {
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('token'),
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => undefined,
    } as unknown as BaseClient;

    const subscription = await new WebSocketClient(client).connect(
      '/v2/state/active-contracts',
      { activeAtOffset: 42 },
      { onMessage: jest.fn() }
    );
    const socket = mockSockets[0];
    if (!socket) throw new Error('Expected WebSocketClient to construct one socket.');

    subscription.pause?.();
    subscription.close();

    expect(socket.resume).toHaveBeenCalledTimes(1);
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(socket.resume.mock.invocationCallOrder[0]).toBeLessThan(socket.close.mock.invocationCallOrder[0] ?? 0);
  });

  it('keeps an error listener after close so cancelling a socket that is still connecting cannot throw', async () => {
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('token'),
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => undefined,
    } as unknown as BaseClient;

    const onError = jest.fn();
    const subscription = await new WebSocketClient(client).connect(
      '/v2/state/active-contracts',
      { activeAtOffset: 42 },
      { onMessage: jest.fn(), onError }
    );
    const socket = mockSockets[0];
    if (!socket) throw new Error('Expected WebSocketClient to construct one socket.');

    subscription.close();
    // `ws` reports the cancelled handshake as an error after close() returns. Emitting on an EventEmitter with no
    // 'error' listener throws, as it would in the process.
    expect(() =>
      socket.emit('error', new Error('WebSocket was closed before the connection was established'))
    ).not.toThrow();
    expect(onError).not.toHaveBeenCalled();
  });

  it('waits indefinitely when no idle timeout is configured', async () => {
    jest.useFakeTimers();
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('token'),
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => undefined,
    } as unknown as BaseClient;
    const onError = jest.fn();

    await new WebSocketClient(client).connect(
      '/v2/state/active-contracts',
      { activeAtOffset: 42 },
      { onMessage: jest.fn(), onError }
    );
    const socket = mockSockets[0];
    if (!socket) throw new Error('Expected WebSocketClient to construct one socket.');

    socket.emit('open');
    await jest.advanceTimersByTimeAsync(60 * 60 * 1000);

    expect(onError).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
  });

  it('rejects an invalid idle timeout', async () => {
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('token'),
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => undefined,
    } as unknown as BaseClient;

    await expect(
      new WebSocketClient(client).connect(
        '/v2/state/active-contracts',
        { activeAtOffset: 42 },
        { onMessage: jest.fn() },
        { idleTimeoutMs: -1 }
      )
    ).rejects.toThrow('WebSocket idleTimeoutMs must be a non-negative finite number');
  });

  it('rejects an idle timeout above Node setTimeout maximum delay', async () => {
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('token'),
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => undefined,
    } as unknown as BaseClient;

    await expect(
      new WebSocketClient(client).connect(
        '/v2/state/active-contracts',
        { activeAtOffset: 42 },
        { onMessage: jest.fn() },
        { idleTimeoutMs: 2 ** 31 }
      )
    ).rejects.toThrow('WebSocket idleTimeoutMs must not exceed 2147483647');
  });

  it('isolates a rejected close callback after delivering the close event', async () => {
    const loggerError = jest.fn();
    const logRequestResponse = jest.fn().mockResolvedValue(undefined);
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('token'),
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => ({ logRequestResponse, error: loggerError }),
    } as unknown as BaseClient;
    const closeError = new Error('close callback failed');
    const onClose = jest.fn(async (): Promise<void> => {
      await Promise.resolve();
      throw closeError;
    });

    await new WebSocketClient(client).connect(
      '/v2/state/active-contracts',
      { activeAtOffset: 42 },
      { onMessage: jest.fn(), onClose }
    );
    const socket = mockSockets[0];
    if (!socket) throw new Error('Expected WebSocketClient to construct one socket.');

    socket.emit('close', 1000, Buffer.from('snapshot complete'));
    await new Promise((resolve) => setImmediate(resolve));

    expect(onClose).toHaveBeenCalledWith(1000, 'snapshot complete');
    expect(loggerError).toHaveBeenCalledWith('WebSocket onClose handler failed', {
      error: closeError.message,
    });
  });

  it('reopens once with the refreshed token after a handshake 401 and reports a second 401', async () => {
    const refreshRejectedToken = jest.fn().mockResolvedValue('fresh-token');
    const invalidateRejectedToken = jest.fn();
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('stale-token'),
      refreshRejectedToken,
      invalidateRejectedToken,
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => undefined,
    } as unknown as BaseClient;
    const onMessage = jest.fn();
    const onError = jest.fn();

    await new WebSocketClient(client).connect('/v2/updates', { beginExclusive: 0 }, { onMessage, onError });
    const first = mockSockets[0];
    if (!first) throw new Error('Expected WebSocketClient to construct one socket.');

    first.emit('error', new Error('Unexpected server response: 401'));
    await new Promise((resolve) => setImmediate(resolve));

    expect(onError).not.toHaveBeenCalled();
    expect(refreshRejectedToken).toHaveBeenCalledTimes(1);
    expect(refreshRejectedToken).toHaveBeenCalledWith('stale-token');
    expect(mockSockets).toHaveLength(2);
    const second = mockSockets[1];
    if (!second) throw new Error('Expected the handshake retry to open a second socket.');
    expect(second.authorization).toBe('Bearer fresh-token');

    second.emit('open');
    expect(second.send).toHaveBeenCalledWith(JSON.stringify({ beginExclusive: 0 }));
    second.emit('error', new Error('Unexpected server response: 401'));
    await new Promise((resolve) => setImmediate(resolve));

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'Unexpected server response: 401' }));
    expect(invalidateRejectedToken).toHaveBeenCalledWith('fresh-token');
    expect(mockSockets).toHaveLength(2);
    expect(onMessage).not.toHaveBeenCalled();
  });

  it('delivers messages after a handshake 401 once the replacement socket opens', async () => {
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('stale-token'),
      refreshRejectedToken: jest.fn().mockResolvedValue('fresh-token'),
      invalidateRejectedToken: jest.fn(),
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => undefined,
    } as unknown as BaseClient;
    const onMessage = jest.fn();
    const onError = jest.fn();

    await new WebSocketClient(client).connect('/v2/updates', { beginExclusive: 0 }, { onMessage, onError });
    mockSockets[0]?.emit('error', new Error('Unexpected server response: 401'));
    await new Promise((resolve) => setImmediate(resolve));
    const second = mockSockets[1];
    if (!second) throw new Error('Expected the handshake retry to open a second socket.');

    second.emit('open');
    second.emit('message', Buffer.from('{"ok":true}'));
    await new Promise((resolve) => setImmediate(resolve));

    expect(onError).not.toHaveBeenCalled();
    expect(onMessage).toHaveBeenCalledWith({ ok: true }, '{"ok":true}');
  });

  it('does not reopen after a handshake 403', async () => {
    const refreshRejectedToken = jest.fn().mockResolvedValue('fresh-token');
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('stale-token'),
      refreshRejectedToken,
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => undefined,
    } as unknown as BaseClient;
    const onError = jest.fn();

    await new WebSocketClient(client).connect('/v2/updates', {}, { onMessage: jest.fn(), onError });
    mockSockets[0]?.emit('error', new Error('Unexpected server response: 403'));
    await new Promise((resolve) => setImmediate(resolve));

    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'Unexpected server response: 403' }));
    expect(refreshRejectedToken).not.toHaveBeenCalled();
    expect(mockSockets).toHaveLength(1);
  });

  it('does not refresh when the handshake had no bearer token', async () => {
    const refreshRejectedToken = jest.fn().mockResolvedValue('fresh-token');
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue(''),
      refreshRejectedToken,
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => undefined,
    } as unknown as BaseClient;

    await new WebSocketClient(client).connect('/v2/updates', {}, { onMessage: jest.fn() });
    const socket = mockSockets[0];
    if (!socket) throw new Error('Expected WebSocketClient to construct one socket.');

    socket.emit('error', new Error('Unexpected server response: 401'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(refreshRejectedToken).not.toHaveBeenCalled();
  });

  it('logs a handshake refresh failure without rejecting the subscription', async () => {
    const loggerError = jest.fn();
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('stale-token'),
      refreshRejectedToken: jest.fn().mockRejectedValue(new Error('refresh failed')),
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => ({ error: loggerError }),
    } as unknown as BaseClient;

    const onError = jest.fn();
    await expect(
      new WebSocketClient(client).connect('/v2/updates', {}, { onMessage: jest.fn(), onError })
    ).resolves.toEqual(expect.objectContaining({ close: expect.any(Function) }));
    const socket = mockSockets[0];
    if (!socket) throw new Error('Expected WebSocketClient to construct one socket.');

    socket.emit('error', new Error('Unexpected server response: 401'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'refresh failed' }));
    expect(loggerError).toHaveBeenCalledWith('WebSocket authorization retry failed', {
      reason: 'handshake_401',
      error: 'refresh failed',
    });
  });

  it('does not open a replacement socket when close() wins the refresh', async () => {
    let release: (token: string) => void = () => undefined;
    const refreshRejectedToken = jest.fn(
      async () =>
        new Promise<string>((resolve) => {
          release = resolve;
        })
    );
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('stale-token'),
      refreshRejectedToken,
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => undefined,
    } as unknown as BaseClient;
    const onError = jest.fn();

    const subscription = await new WebSocketClient(client).connect(
      '/v2/updates',
      {},
      { onMessage: jest.fn(), onError }
    );
    mockSockets[0]?.emit('error', new Error('Unexpected server response: 401'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(refreshRejectedToken).toHaveBeenCalledTimes(1);

    subscription.close();
    release('fresh-token');
    await new Promise((resolve) => setImmediate(resolve));

    expect(mockSockets).toHaveLength(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('reopens once when the first frame is a redacted security-sensitive error and reports the second', async () => {
    const refreshRejectedToken = jest.fn().mockResolvedValue('fresh-token');
    const invalidateRejectedToken = jest.fn();
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('stale-token'),
      refreshRejectedToken,
      invalidateRejectedToken,
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => undefined,
    } as unknown as BaseClient;
    const onMessage = jest.fn();

    await new WebSocketClient(client).connect(
      '/v2/state/active-contracts',
      { activeAtOffset: 42 },
      { onMessage, onError: jest.fn() }
    );
    const first = mockSockets[0];
    if (!first) throw new Error('Expected WebSocketClient to construct one socket.');
    first.emit('open');
    first.emit('message', Buffer.from(JSON.stringify(redactedFrame(16))));
    await new Promise((resolve) => setImmediate(resolve));

    expect(onMessage).not.toHaveBeenCalled();
    expect(refreshRejectedToken).toHaveBeenCalledWith('stale-token');
    const second = mockSockets[1];
    if (!second) throw new Error('Expected the redacted frame to open a second socket.');
    expect(second.authorization).toBe('Bearer fresh-token');

    second.emit('open');
    expect(second.send).toHaveBeenCalledWith(JSON.stringify({ activeAtOffset: 42 }));
    second.emit('message', Buffer.from(JSON.stringify(redactedFrame(16))));
    await new Promise((resolve) => setImmediate(resolve));

    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledWith(redactedFrame(16), JSON.stringify(redactedFrame(16)));
    expect(invalidateRejectedToken).toHaveBeenCalledWith('fresh-token');
    expect(mockSockets).toHaveLength(2);
  });

  it('does not reopen after invalid JSON when a redacted frame follows', async () => {
    const refreshRejectedToken = jest.fn().mockResolvedValue('fresh-token');
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('stale-token'),
      refreshRejectedToken,
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => undefined,
    } as unknown as BaseClient;
    const onMessage = jest.fn();
    const onError = jest.fn();

    await new WebSocketClient(client).connect(
      '/v2/state/active-contracts',
      { activeAtOffset: 42 },
      { onMessage, onError }
    );
    const socket = mockSockets[0];
    if (!socket) throw new Error('Expected WebSocketClient to construct one socket.');

    socket.emit('message', Buffer.from('{'));
    socket.emit('message', Buffer.from(JSON.stringify(redactedFrame(16))));
    await new Promise((resolve) => setImmediate(resolve));

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onMessage).not.toHaveBeenCalled();
    expect(refreshRejectedToken).not.toHaveBeenCalled();
    expect(mockSockets).toHaveLength(1);
  });

  it('does not refresh a redacted frame whose gRPC status is PERMISSION_DENIED', async () => {
    const refreshRejectedToken = jest.fn().mockResolvedValue('fresh-token');
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('stale-token'),
      refreshRejectedToken,
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => undefined,
    } as unknown as BaseClient;
    const onMessage = jest.fn();

    await new WebSocketClient(client).connect('/v2/state/active-contracts', { activeAtOffset: 42 }, { onMessage });
    const socket = mockSockets[0];
    if (!socket) throw new Error('Expected WebSocketClient to construct one socket.');
    socket.emit('open');
    socket.emit('message', Buffer.from(JSON.stringify(redactedFrame(7))));
    await new Promise((resolve) => setImmediate(resolve));

    expect(refreshRejectedToken).not.toHaveBeenCalled();
    expect(mockSockets).toHaveLength(1);
    expect(onMessage).toHaveBeenCalledWith(redactedFrame(7), JSON.stringify(redactedFrame(7)));
  });

  it('does not replay a redacted frame after a data frame has been delivered', async () => {
    const refreshRejectedToken = jest.fn().mockResolvedValue('fresh-token');
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('token'),
      refreshRejectedToken,
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => undefined,
    } as unknown as BaseClient;
    const onMessage = jest.fn();

    await new WebSocketClient(client).connect('/v2/state/active-contracts', { activeAtOffset: 42 }, { onMessage });
    const socket = mockSockets[0];
    if (!socket) throw new Error('Expected WebSocketClient to construct one socket.');
    socket.emit('message', Buffer.from('{"contractEntry":{"id":1}}'));
    socket.emit('message', Buffer.from(JSON.stringify(redactedFrame(16))));
    await new Promise((resolve) => setImmediate(resolve));

    expect(onMessage).toHaveBeenCalledTimes(2);
    expect(refreshRejectedToken).not.toHaveBeenCalled();
    expect(mockSockets).toHaveLength(1);
  });

  it('keeps the replacement token when the second redacted frame is an internal error', async () => {
    const invalidateRejectedToken = jest.fn();
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('stale-token'),
      refreshRejectedToken: jest.fn().mockResolvedValue('fresh-token'),
      invalidateRejectedToken,
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => undefined,
    } as unknown as BaseClient;
    const onMessage = jest.fn();

    await new WebSocketClient(client).connect('/v2/state/active-contracts', { activeAtOffset: 1 }, { onMessage });
    mockSockets[0]?.emit('message', Buffer.from(JSON.stringify(redactedFrame(13))));
    await new Promise((resolve) => setImmediate(resolve));
    mockSockets[1]?.emit('message', Buffer.from(JSON.stringify(redactedFrame(13))));
    await new Promise((resolve) => setImmediate(resolve));

    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(invalidateRejectedToken).not.toHaveBeenCalled();
    expect(mockSockets).toHaveLength(2);
  });

  it('does not recover a second time when a handshake retry is followed by a redacted frame', async () => {
    const refreshRejectedToken = jest.fn().mockResolvedValue('fresh-token');
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('stale-token'),
      refreshRejectedToken,
      invalidateRejectedToken: jest.fn(),
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => undefined,
    } as unknown as BaseClient;
    const onMessage = jest.fn();

    await new WebSocketClient(client).connect('/v2/updates', {}, { onMessage });
    mockSockets[0]?.emit('error', new Error('Unexpected server response: 401'));
    await new Promise((resolve) => setImmediate(resolve));
    mockSockets[1]?.emit('message', Buffer.from(JSON.stringify(redactedFrame(16))));
    await new Promise((resolve) => setImmediate(resolve));

    expect(refreshRejectedToken).toHaveBeenCalledTimes(1);
    expect(mockSockets).toHaveLength(2);
    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  it('reports CONNECTING while the authorization retry is in flight', async () => {
    let release: (token: string) => void = () => undefined;
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('stale-token'),
      refreshRejectedToken: jest.fn(
        async () =>
          new Promise<string>((resolve) => {
            release = resolve;
          })
      ),
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => undefined,
    } as unknown as BaseClient;

    const subscription = await new WebSocketClient(client).connect('/v2/updates', {}, { onMessage: jest.fn() });
    mockSockets[0]?.emit('error', new Error('Unexpected server response: 401'));
    await new Promise((resolve) => setImmediate(resolve));

    expect(subscription.getConnectionState()).toBe(0);
    expect(subscription.isConnected()).toBe(false);
    release('fresh-token');
    await new Promise((resolve) => setImmediate(resolve));
    expect(subscription.getConnectionState()).toBe(1);
  });

  it('keeps a caller pause on the replacement socket and runs onOpen only once', async () => {
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('stale-token'),
      refreshRejectedToken: jest.fn().mockResolvedValue('fresh-token'),
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => undefined,
    } as unknown as BaseClient;
    const onOpen = jest.fn();

    const subscription = await new WebSocketClient(client).connect(
      '/v2/state/active-contracts',
      { activeAtOffset: 1 },
      { onMessage: jest.fn(), onOpen }
    );
    const first = mockSockets[0];
    if (!first) throw new Error('Expected WebSocketClient to construct one socket.');
    first.emit('open');
    subscription.pause?.();
    first.emit('message', Buffer.from(JSON.stringify(redactedFrame(16))));
    await new Promise((resolve) => setImmediate(resolve));
    const second = mockSockets[1];
    if (!second) throw new Error('Expected the redacted frame to open a second socket.');
    second.emit('open');

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(second.pause).toHaveBeenCalledTimes(1);
  });

  it('fails the subscription when an in-flight onOpen rejects after the socket was replaced', async () => {
    let rejectOpen: (error: Error) => void = () => undefined;
    const openFailed = new Error('open setup failed');
    const onOpen = jest.fn(
      async () =>
        new Promise<void>((_resolve, reject) => {
          rejectOpen = reject;
        })
    );
    const onError = jest.fn();
    const onMessage = jest.fn();
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('stale-token'),
      refreshRejectedToken: jest.fn().mockResolvedValue('fresh-token'),
      getTokenIssuedAt: () => null,
      getTokenExpiryTime: () => null,
      getLogger: () => undefined,
    } as unknown as BaseClient;

    await new WebSocketClient(client).connect(
      '/v2/state/active-contracts',
      { activeAtOffset: 1 },
      { onMessage, onError, onOpen }
    );
    const first = mockSockets[0];
    if (!first) throw new Error('Expected WebSocketClient to construct one socket.');
    first.emit('open');
    first.emit('message', Buffer.from(JSON.stringify(redactedFrame(16))));
    await new Promise((resolve) => setImmediate(resolve));
    const second = mockSockets[1];
    if (!second) throw new Error('Expected the redacted frame to open a second socket.');

    rejectOpen(openFailed);
    await new Promise((resolve) => setImmediate(resolve));
    second.emit('message', Buffer.from('{"contractEntry":{"id":1}}'));

    expect(onError).toHaveBeenCalledWith(openFailed);
    expect(onMessage).not.toHaveBeenCalled();
    expect(second.close).toHaveBeenCalledWith(1011, 'Open handler failed');
    expect(mockSockets).toHaveLength(2);
  });

  it('aborts an in-flight proactive refresh when the handshake is retried', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-07-10T04:00:00.000Z'));
    const now = Date.now();
    const signals: AbortSignal[] = [];
    const onTokenRefreshNeeded = jest.fn(async (abortSignal?: AbortSignal) => {
      if (abortSignal) signals.push(abortSignal);
      return new Promise<void>(() => undefined);
    });
    const client = {
      getApiUrl: () => 'https://ledger.example',
      authenticate: jest.fn().mockResolvedValue('stale-token'),
      refreshRejectedToken: jest.fn().mockResolvedValue('fresh-token'),
      getTokenIssuedAt: () => now - 120_000,
      getTokenExpiryTime: () => now - 60_000,
      getLogger: () => undefined,
    } as unknown as BaseClient;

    await new WebSocketClient(client).connect('/v2/updates', {}, { onMessage: jest.fn() }, { onTokenRefreshNeeded });
    await jest.advanceTimersByTimeAsync(0);
    expect(signals[0]?.aborted).toBe(false);

    mockSockets[0]?.emit('error', new Error('Unexpected server response: 401'));

    expect(signals[0]?.aborted).toBe(true);
    expect(onTokenRefreshNeeded).toHaveBeenCalledTimes(1);
  });
});

function redactedFrame(grpcCodeValue: number): Record<string, unknown> {
  return {
    code: 'NA',
    cause: 'A security-sensitive error has been received',
    correlationId: null,
    traceId: null,
    context: { ledger_api_error: 'invalid token' },
    resources: [],
    errorCategory: 8,
    grpcCodeValue,
    retryInfo: null,
    definiteAnswer: null,
  };
}
