import { CantonRuntime, ScanApiClient } from '../../../../src';
import { buildIntegrationTestClientConfig } from '@fairmint/canton-dev-tools/testing';

let client: ScanApiClient | null = null;

export function getClient(): ScanApiClient {
  if (!client) {
    const config = buildIntegrationTestClientConfig();
    // cn-quickstart's nginx routes the scan API by virtual host, so the hostname must be scan.localhost.
    client = new ScanApiClient(new CantonRuntime(config), {
      scanApiUrls: ['http://scan.localhost:4000/api/scan'],
    });
  }
  return client;
}
