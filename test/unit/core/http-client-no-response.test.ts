import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { ApiError, NetworkError, UnknownMutationOutcomeError } from '../../../src/core/errors';
import { HttpClient } from '../../../src/core/http/HttpClient';

/** Runs `use` against a server that drops every connection without answering. */
async function withResettingServer(use: (url: string) => Promise<void>): Promise<void> {
  const server = http.createServer((request) => {
    request.socket.destroy();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v2/version`);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
}

/** A loopback URL nothing listens on. */
async function refusedUrl(): Promise<string> {
  let url = '';
  await withResettingServer(async (served) => {
    url = served;
  });
  return url;
}

async function failureOf(request: Promise<unknown>): Promise<unknown> {
  return request.then(
    () => undefined,
    (error: unknown) => error
  );
}

function createClient(): HttpClient {
  const client = new HttpClient();
  client.setRetryConfig({ maxRetries: 0, delayMs: 0 });
  return client;
}

describe('HttpClient when no response arrives', () => {
  it('reports a dropped connection as a NetworkError with its transport code', async () => {
    await withResettingServer(async (url) => {
      const error = await failureOf(createClient().makeGetRequest(url));

      expect(error).toBeInstanceOf(NetworkError);
      expect(error).not.toBeInstanceOf(ApiError);
      expect(error).toMatchObject({
        code: 'NETWORK_ERROR',
        context: { transportCode: 'ECONNRESET' },
        message: `HTTP undefined [request: get ${url}] (no response: ECONNRESET - socket hang up)`,
      });
    });
  });

  it('reports a refused connection as a NetworkError with its transport code', async () => {
    const url = await refusedUrl();

    const error = await failureOf(createClient().makeGetRequest(url));

    expect(error).toBeInstanceOf(NetworkError);
    expect(error).toMatchObject({ context: { transportCode: 'ECONNREFUSED' } });
    expect((error as Error).message).toContain(`HTTP undefined [request: get ${url}]`);
  });

  it('keeps an unanswered mutation ambiguous, with the NetworkError as its cause', async () => {
    await withResettingServer(async (url) => {
      const error = await failureOf(createClient().makePostRequest(url, {}));

      expect(error).toBeInstanceOf(UnknownMutationOutcomeError);
      const { cause } = error as UnknownMutationOutcomeError;
      expect(cause).toBeInstanceOf(NetworkError);
      expect(cause).toMatchObject({ context: { transportCode: 'ECONNRESET' } });
    });
  });
});
