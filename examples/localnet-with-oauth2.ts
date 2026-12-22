#!/usr/bin/env tsx
/**
 * Example: connect to cn-quickstart with OAuth2 (Keycloak) authentication
 *
 * Prerequisites:
 *
 * - Cn-quickstart is running with OAuth2 enabled
 * - Run `cd quickstart && make setup` and choose "with OAuth2"
 * - Run `cd quickstart && make start`
 *
 * The SDK acquires and refreshes the token and sends it with every API call.
 *
 * Usage: npx tsx canton-node-sdk/examples/localnet-with-oauth2.ts
 */

import { CantonRuntime, LedgerJsonApiClient, ValidatorApiClient } from '../src';

async function main(): Promise<void> {
  console.log('🔌 Connecting to Canton Network LocalNet with OAuth2...\n');

  try {
    // On `localnet` the SDK supplies cn-quickstart's Keycloak URL, API endpoints and client credentials.
    const runtime = new CantonRuntime({
      network: 'localnet',
    });
    const validatorClient = new ValidatorApiClient(runtime);

    const jsonClient = new LedgerJsonApiClient(runtime);

    console.log('🔐 Authenticating with OAuth2...');

    // API calls authenticate by themselves; this only tests authentication.
    const token = await validatorClient.authenticate();
    console.log('✅ Authentication successful!');
    console.log(`   Token acquired: ${token.substring(0, 50)}...\n`);

    console.log('📡 Calling Validator API: getUserStatus()...');

    const userStatus = await validatorClient.getUserStatus();

    console.log('✅ API call successful!\n');
    console.log('User Status:');
    console.log(JSON.stringify(userStatus, null, 2));

    console.log('\n✨ Connection test successful!');
    console.log('\n📚 What the SDK did for you with just { network: "localnet" }:');
    console.log('   1. Auto-configured OAuth2 URL (http://localhost:8082/realms/AppProvider/...)');
    console.log('   2. Auto-configured API endpoints (Validator: 3903, JSON API: 3975)');
    console.log('   3. Auto-configured client credentials (app-provider-validator)');
    console.log('   4. Connected to Keycloak and got access token');
    console.log('   5. Automatically included Bearer token in all API requests');
    console.log('   6. Will auto-refresh token when it expires');

    console.log('\n📡 Testing Ledger JSON API: getVersion()...');
    const version = await jsonClient.getVersion();
    console.log('✅ Ledger JSON API call successful!\n');
    console.log('Ledger API Version:', version.version);
    console.log('Features:', JSON.stringify(version.features, null, 2));

    console.log('\n💡 Next steps:');
    console.log('   - Try other Validator API methods: getWalletBalance(), getAmulets(), etc.');
    console.log('   - Try Ledger JSON API methods: listUsers(), getLedgerEnd(), etc.');
    console.log('   - Check out canton-node-sdk/scripts/examples/ for more examples');
    console.log('   - Explore the web UIs:');
    console.log('     • Wallet: http://wallet.localhost:3000');
    console.log('     • Scan:   http://scan.localhost:4000');

    process.exit(0);
  } catch (error) {
    console.error('\n❌ Error:');
    if (error instanceof Error) {
      console.error(`   ${error.message}`);
      if (error.message.includes('ECONNREFUSED')) {
        console.log('\n💡 Make sure cn-quickstart is running:');
        console.log('   cd quickstart && make start');
      } else if (error.message.includes('401') || error.message.includes('authentication')) {
        console.log('\n💡 Authentication failed. This could mean:');
        console.log('   1. cn-quickstart is not configured with OAuth2');
        console.log('      → Run: cd quickstart && make setup (choose "with OAuth2")');
        console.log('   2. Keycloak is not accessible');
        console.log('      → Check: http://localhost:8082');
      }
    } else {
      console.error(error);
    }
    process.exit(1);
  }
}

void main();
