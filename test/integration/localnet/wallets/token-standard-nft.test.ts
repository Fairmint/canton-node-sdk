/**
 * The wallet against a token-standard registry given by URL and admin party, end to end on LocalNet: a soulbound equity
 * certificate (`EquityCertificateNft-v01`, a CIP-0112 holding, a Canton NFT Profile `Nft` and a `Credential`) offered
 * through a V2 mint offer, accepted by the holder through the wallet, then listed as an item and a credential; a second
 * offer withdrawn by the transfer agent; and a registry URL that serves another admin refused.
 *
 * Needs the certificate's DARs, which this repository does not ship: set `FAIRMINT_DAML_DARS_DIR` to a directory with
 * the `@fairmint/daml-dars` 0.2.0 files (`manifest.json` and `dars/`; Fairmint/daml `npm-dars/`), or install that
 * package. Without them, or without a running LocalNet, the suite skips (and says why).
 *
 * The registry's HTTP API is a tiny local server that answers the metadata and choice-context endpoints the way a
 * certificate registry does (the certificate's offer needs no context); the wallet reaches the ledger through a
 * CIP-0103 provider over the participant's Ledger JSON API.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

import { getLocalnetParticipantAdminLedgerClient, retry } from '@fairmint/canton-dev-tools/testing';
import type { LedgerJsonApiClient } from '../../../../src';
import type { Cip103Provider, Cip103Request } from '../../../../src/wallets/cip103';
import { isWalletError } from '../../../../src/wallets/errors';
import { createWallet, type Wallet } from '../../../../src/wallets/wallet';

const OFFER_TEMPLATE_ID = '#EquityCertificateNft-v01:Fairmint.EquityCertificateNft.Certificate:EquityCertificateOffer';
/** The DARs the certificate needs, in upload order (each DAR also carries its own dependencies). */
const DAR_PACKAGES = [
  'EquityCertificateShared',
  'fairmint-placeholder-splice-api-token-non-fungible-v1',
  'fairmint-placeholder-splice-api-credential-record-v1',
  'NftProfileUtils-v01',
  'EquityCertificateNft-v01',
] as const;
const TEST_TIMEOUT_MS = 300_000;

interface DarManifest {
  readonly packages: ReadonlyArray<{ readonly name: string; readonly file: string }>;
}

/** The directory holding `manifest.json` and `dars/`, or undefined when neither the env var nor the package gives one. */
function darsDirectory(): string | undefined {
  const fromEnv = process.env['FAIRMINT_DAML_DARS_DIR'];
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv;
  try {
    return path.dirname(require.resolve('@fairmint/daml-dars/manifest.json'));
  } catch {
    return undefined;
  }
}

/** The DAR files of {@link DAR_PACKAGES}, or why they cannot be used. */
function certificateDars(): { readonly files: string[] } | { readonly missing: string } {
  const dir = darsDirectory();
  if (dir === undefined) return { missing: 'set FAIRMINT_DAML_DARS_DIR or install @fairmint/daml-dars >= 0.2.0' };
  const manifestPath = path.join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) return { missing: `${manifestPath} does not exist` };
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as DarManifest;
  const files: string[] = [];
  for (const name of DAR_PACKAGES) {
    const entry = manifest.packages.find((candidate) => candidate.name === name);
    const file = entry === undefined ? undefined : path.join(dir, 'dars', entry.file);
    if (file === undefined || !existsSync(file)) return { missing: `${name} is not in ${dir}` };
    files.push(file);
  }
  return { files };
}

const dars = certificateDars();
const describeWithDars = 'files' in dars ? describe : describe.skip;
if ('missing' in dars) {
  console.warn(`Skipping the token-standard NFT wallet suite: ${dars.missing}`);
}

interface RegistryServer {
  readonly url: string;
  /** The `adminId` the server answers; change it to serve another admin. */
  adminId: string;
  readonly paths: string[];
  close(): Promise<void>;
}

/** A local registry API: metadata info and instrument lookup, and empty choice contexts for every transfer action. */
async function startRegistry(adminId: string): Promise<RegistryServer> {
  const paths: string[] = [];
  const state = { adminId };
  const send = (response: ServerResponse, status: number, body: unknown): void => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  };
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = request.url ?? '';
    paths.push(`${request.method ?? ''} ${url}`);
    request.resume();
    if (request.method === 'GET' && url === '/registry/metadata/v1/info') {
      send(response, 200, { adminId: state.adminId, supportedApis: { 'splice-api-token-metadata-v1': 1 } });
    } else if (request.method === 'GET' && url.startsWith('/registry/metadata/v1/instruments/')) {
      const id = decodeURIComponent(url.slice('/registry/metadata/v1/instruments/'.length));
      send(response, 200, {
        id,
        name: 'Equity certificate',
        symbol: 'CERT',
        decimals: 0,
        supportedApis: { 'splice-api-token-holding-v2': 0, 'splice-api-token-transfer-instruction-v2': 0 },
      });
    } else if (
      request.method === 'POST' &&
      /^\/registry\/transfer-instruction\/v[12]\/[^/]+\/choice-contexts\//.test(url)
    ) {
      send(response, 200, { choiceContextData: { values: {} }, disclosedContracts: [] });
    } else {
      send(response, 404, { error: 'not found' });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    get adminId() {
      return state.adminId;
    },
    set adminId(value: string) {
      state.adminId = value;
    },
    paths,
    close: async () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

type IdentifierFilter =
  | { TemplateFilter: { value: { templateId: string } } }
  | { InterfaceFilter: { value: { interfaceId: string; includeInterfaceView: boolean } } };

/**
 * A CIP-0103 provider for `party` over the participant's Ledger JSON API: the reads and the submission the wallet
 * makes.
 */
function ledgerProvider(client: LedgerJsonApiClient, party: string): Cip103Provider {
  return {
    on: () => undefined,
    removeListener: () => undefined,
    async request(args: Cip103Request) {
      if (args.method === 'ledgerApi') {
        const { resource, body } = args.params;
        if (resource === '/v2/state/ledger-end') return client.getLedgerEnd({});
        if (resource === '/v2/state/active-contracts' && body !== undefined) {
          const request = body as {
            activeAtOffset: number;
            eventFormat: {
              filtersByParty: Record<string, { cumulative: Array<{ identifierFilter: IdentifierFilter }> }>;
            };
          };
          const filters = request.eventFormat.filtersByParty[party]?.cumulative ?? [];
          const templateIds = filters.flatMap(({ identifierFilter }) =>
            'TemplateFilter' in identifierFilter ? [identifierFilter.TemplateFilter.value.templateId] : []
          );
          const interfaceIds = filters.flatMap(({ identifierFilter }) =>
            'InterfaceFilter' in identifierFilter ? [identifierFilter.InterfaceFilter.value.interfaceId] : []
          );
          return client.getActiveContracts({
            parties: [party],
            activeAtOffset: request.activeAtOffset,
            ...(templateIds.length > 0 && { templateIds }),
            ...(interfaceIds.length > 0 && { interfaceIds, includeInterfaceView: true }),
          });
        }
        throw new Error(`ledgerApi ${resource} is not served by this test provider`);
      }
      if (args.method === 'prepareExecuteAndWait') {
        const { commandId, commands, disclosedContracts, actAs } = args.params;
        const response = await client.submitAndWaitForTransaction({
          commandId,
          actAs,
          commands: commands as never,
          ...(disclosedContracts !== undefined && { disclosedContracts: disclosedContracts as never }),
        });
        return { tx: { status: 'executed', commandId, payload: { updateId: response.transaction.updateId } } };
      }
      throw new Error(`${args.method} is not served by this test provider`);
    },
  };
}

async function resolveUserId(client: LedgerJsonApiClient): Promise<string> {
  return client.getUserId() ?? (await client.getAuthenticatedUser({})).user.id;
}

async function allocate(client: LedgerJsonApiClient, userId: string, hint: string): Promise<string> {
  const {
    partyDetails: { party },
  } = await client.allocateParty({
    partyIdHint: `nft-wallet-${hint}-${randomUUID().slice(0, 8)}`,
    identityProviderId: '',
    synchronizerId: '',
    userId,
  });
  return party;
}

describeWithDars('Wallet / token-standard registry: a soulbound certificate (LocalNet)', () => {
  let client: LedgerJsonApiClient;
  let registryServer: RegistryServer | undefined;
  const registry = (): RegistryServer => {
    if (registryServer === undefined) throw new Error('the registry server did not start');
    return registryServer;
  };
  let parties: { issuer: string; sysop: string; ta: string; holder: string };
  let unavailable: string | undefined;

  beforeAll(async () => {
    try {
      client = await getLocalnetParticipantAdminLedgerClient();
      await client.getLedgerEnd({});
    } catch (error) {
      unavailable = `LocalNet is not reachable (${error instanceof Error ? error.message : String(error)})`;

      console.warn(`Skipping the token-standard NFT wallet suite: ${unavailable}`);
      return;
    }
    if (!('files' in dars)) return;
    for (const file of dars.files) {
      await client.uploadDar({ darFile: readFileSync(file) });
    }
    const userId = await resolveUserId(client);
    parties = {
      issuer: await allocate(client, userId, 'issuer'),
      sysop: await allocate(client, userId, 'sysop'),
      ta: await allocate(client, userId, 'ta'),
      holder: await allocate(client, userId, 'holder'),
    };
    registryServer = await startRegistry(parties.ta);
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    await registryServer?.close();
  });

  /** The transfer agent's mint offer of a fresh certificate to the holder; returns its instrument id text. */
  async function offerCertificate(): Promise<string> {
    const certificateId = randomUUID();
    const capTableId = `cap-table-${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    await client.submitAndWaitForTransaction({
      commandId: `nft-wallet-offer-${randomUUID()}`,
      actAs: [parties.issuer, parties.sysop, parties.ta],
      commands: [
        {
          CreateCommand: {
            templateId: OFFER_TEMPLATE_ID,
            createArguments: {
              issuer: parties.issuer,
              system_operator: parties.sysop,
              transfer_agent: parties.ta,
              holder: parties.holder,
              identity: { cap_table_id: capTableId, stakeholder_id: 'stakeholder-1', stock_class_id: 'class-1' },
              certificate_id: certificateId,
              supersedes: null,
              lot_id: null,
              quantity: null,
              meta: { values: { 'cip-tbd-nft/nft-name': 'Test certificate' } },
              requested_at: new Date(now - 60_000).toISOString(),
              execute_before: new Date(now + 60 * 60_000).toISOString(),
              reason: 'Issued by the LocalNet wallet test',
            },
          },
        },
      ],
    });
    return `cip-tbd-nft/id:nft/${capTableId}/${certificateId}`;
  }

  function walletOf(party: string): Wallet {
    return createWallet({
      provider: ledgerProvider(client, party),
      partyId: party,
      network: 'devnet',
      cantonCoin: false,
      // DA's registry is not on LocalNet: answer its operator lookup locally, so no request leaves the machine.
      registry: {
        fetch: async () => ({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ partyId: 'no-da-operator::1220' }),
        }),
      },
      registries: [
        { url: registry().url, adminParty: parties.ta, requiredSignatories: [parties.issuer, parties.sysop] },
      ],
    });
  }

  test(
    'the holder accepts a V2 mint offer and the wallet lists the soulbound item and its credential',
    async () => {
      if (unavailable !== undefined) return;
      const instrumentText = await offerCertificate();
      const holder = walletOf(parties.holder);
      const offer = await retry(
        async () => {
          const found = (await holder.loadState()).transferOffers.incoming.find(
            (candidate) => candidate.instrumentId.id === instrumentText
          );
          if (found === undefined) throw new Error('the mint offer is not listed yet');
          return found;
        },
        { description: 'the mint offer in the holder wallet' }
      );
      expect(offer).toMatchObject({ registry: 'token-standard', standard: 'v2', mint: true, sender: parties.ta });

      await holder.acceptTransferOffer(offer.contractId);
      expect(registry().paths).toContain(
        `POST /registry/transfer-instruction/v2/${offer.contractId}/choice-contexts/accept`
      );

      const state = await holder.loadState();
      const item = state.nfts?.find((candidate) => candidate.instrumentId.id === instrumentText);
      expect(item).toMatchObject({
        nft: { mode: 'soulbound', uniqueness: 'policy', revocable: true, supersedes: null },
        transferable: false,
        content: { name: 'Test certificate' },
        registryInstrument: expect.objectContaining({ symbol: 'CERT' }),
      });
      expect(state.credentials?.some((credential) => credential.admin === parties.ta)).toBe(true);
      expect(state.transferOffers.incoming.some((candidate) => candidate.contractId === offer.contractId)).toBe(false);

      await expect(
        holder.planTransfer({
          receiver: parties.issuer,
          instrumentId: { admin: parties.ta, id: instrumentText },
          amount: '1',
        })
      ).rejects.toThrow('soulbound');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'the transfer agent withdraws a mint offer through V2',
    async () => {
      if (unavailable !== undefined) return;
      const instrumentText = await offerCertificate();
      const ta = walletOf(parties.ta);
      const outgoing = (await ta.loadState()).transferOffers.outgoing.find(
        (candidate) => candidate.instrumentId.id === instrumentText
      );
      expect(outgoing).toMatchObject({ mint: true, standard: 'v2' });
      await ta.withdrawTransferOffer(outgoing?.contractId ?? '');
      const after = await ta.loadState();
      expect(after.transferOffers.outgoing.some((candidate) => candidate.instrumentId.id === instrumentText)).toBe(
        false
      );
    },
    TEST_TIMEOUT_MS
  );

  test(
    'a registry URL that serves another admin is refused before anything is submitted',
    async () => {
      if (unavailable !== undefined) return;
      const instrumentText = await offerCertificate();
      registry().adminId = parties.issuer;
      try {
        const holder = walletOf(parties.holder);
        const offer = (await holder.loadState()).transferOffers.incoming.find(
          (candidate) => candidate.instrumentId.id === instrumentText
        );
        const refusal = holder.acceptTransferOffer(offer?.contractId ?? '');
        await expect(refusal).rejects.toThrow('not the configured');
        await expect(refusal.catch((error: unknown) => isWalletError(error))).resolves.toBe(false);
      } finally {
        registry().adminId = parties.ta;
      }
    },
    TEST_TIMEOUT_MS
  );
});
