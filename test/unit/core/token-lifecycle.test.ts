import axios from 'axios';
import { TokenAuthenticationError, TokenLifecycleManager } from '../../../src/core/auth/token-lifecycle';

const oauth2 = {
  type: 'oauth2',
  tokenUrl: 'https://auth.example.test/token',
  clientId: 'client',
  clientSecret: 'secret',
} as const;

describe('TokenLifecycleManager OAuth2 responses', () => {
  let post: jest.SpyInstance;

  beforeEach(() => {
    post = jest.spyOn(axios, 'post');
  });

  afterEach(() => {
    post.mockRestore();
    jest.useRealTimers();
  });

  it.each([null, 42, { token: 'x' }, ''])('rejects access_token %p', async (accessToken) => {
    post.mockResolvedValue({ data: { access_token: accessToken, expires_in: 3600 } });
    const manager = new TokenLifecycleManager(oauth2);

    await expect(manager.authenticate()).rejects.toThrow(TokenAuthenticationError);
  });

  it('sets the expiry from expires_in', async () => {
    jest.useFakeTimers({ now: 1_000_000 });
    post.mockResolvedValue({ data: { access_token: 'a', expires_in: 3600 } });
    const manager = new TokenLifecycleManager(oauth2);

    await expect(manager.authenticate()).resolves.toBe('a');
    expect(manager.getTokenExpiryTime()).toBe(1_000_000 + 3_600_000);
  });

  it('does not let a refreshed token without expires_in inherit the previous deadline', async () => {
    jest.useFakeTimers({ now: 1_000_000 });
    post.mockResolvedValueOnce({ data: { access_token: 'a', expires_in: 60 } });
    const manager = new TokenLifecycleManager(oauth2);
    await manager.authenticate();

    jest.setSystemTime(1_000_000 + 61_000);
    post.mockResolvedValueOnce({ data: { access_token: 'b' } });
    await expect(manager.authenticate()).resolves.toBe('b');
    expect(manager.getTokenExpiryTime()).toBeNull();

    await expect(manager.authenticate()).resolves.toBe('b');
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('expires a generator token after cacheDurationMs, measured from issuance', async () => {
    jest.useFakeTimers({ now: 1_000_000 });
    const manager = new TokenLifecycleManager({
      type: 'generator',
      generate: async () => 'generated-token',
      cacheDurationMs: 60_000,
    });

    await expect(manager.authenticate()).resolves.toBe('generated-token');
    expect(manager.getTokenIssuedAt()).toBe(1_000_000);
    expect(manager.getTokenExpiryTime()).toBe(1_000_000 + 60_000);
  });

  it.each([0, -1, '3600'])('treats expires_in %p as no lifetime', async (expiresIn) => {
    post.mockResolvedValue({ data: { access_token: 'a', expires_in: expiresIn } });
    const manager = new TokenLifecycleManager(oauth2);

    await manager.authenticate();
    expect(manager.getTokenExpiryTime()).toBeNull();
  });
});
