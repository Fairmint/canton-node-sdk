import { getClient } from './setup';

describe('ScanApiClient / Health', () => {
  test('getHealthStatus returns health status', async () => {
    const client = getClient();
    const response = await client.getHealthStatus();

    expect(response).toBeDefined();
  });

  test('getVersion returns API version', async () => {
    const client = getClient();
    const response = await client.getVersion();

    expect(response).toBeDefined();
  });

  test('isReady completes without error', async () => {
    const client = getClient();
    await client.isReady();
  });

  test('isLive completes without error', async () => {
    const client = getClient();
    await client.isLive();
  });

  test('featureSupport returns supported features', async () => {
    const client = getClient();

    const response = await client.featureSupport();

    expect(response).toBeDefined();
  });
});
