import type { LedgerJsonApiClient } from '../../../src/clients/ledger-json-api';
import {
  type NonEmptyPrepareExternalTransactionCommands,
  prepareExternalTransaction,
} from '../../../src/utils/external-signing/prepare-external-transaction';

const COMMANDS = [
  { CreateCommand: { templateId: 'pkg:Module:Template', createArguments: {} } },
] satisfies NonEmptyPrepareExternalTransactionCommands;
const HASHING_SCHEME_VERSION = 'HASHING_SCHEME_VERSION_V2' as const;

const createMockLedgerClient = (): jest.Mocked<LedgerJsonApiClient> =>
  ({
    interactiveSubmissionPrepare: jest.fn().mockResolvedValue({
      preparedTransaction: 'prepared-tx-base64',
      preparedTransactionHash: 'hash-abc123',
      hashingSchemeVersion: 'HASHING_SCHEME_VERSION_V2',
    }),
  }) as unknown as jest.Mocked<LedgerJsonApiClient>;

describe('prepareExternalTransaction', () => {
  let mockClient: jest.Mocked<LedgerJsonApiClient>;

  beforeEach(() => {
    mockClient = createMockLedgerClient();
  });

  it('uses provided commandId', async () => {
    const result = await prepareExternalTransaction({
      ledgerClient: mockClient,
      commands: COMMANDS,
      userId: 'user-123',
      actAs: ['party::fingerprint'],
      synchronizerId: 'sync-123',
      hashingSchemeVersion: HASHING_SCHEME_VERSION,
      commandId: 'custom-command-id',
    });

    expect(result.commandId).toBe('custom-command-id');
    expect(mockClient.interactiveSubmissionPrepare).toHaveBeenCalledWith(
      expect.objectContaining({
        commandId: 'custom-command-id',
      })
    );
  });

  it('returns the prepared transaction with a generated UUID commandId when none is provided', async () => {
    const result = await prepareExternalTransaction({
      ledgerClient: mockClient,
      commands: COMMANDS,
      userId: 'user-123',
      actAs: ['party::fingerprint'],
      synchronizerId: 'sync-123',
      hashingSchemeVersion: HASHING_SCHEME_VERSION,
    });

    expect(result.preparedTransaction).toBe('prepared-tx-base64');
    expect(result.preparedTransactionHash).toBe('hash-abc123');
    expect(result.commandId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('passes required parameters to the ledger client, with defaults for the optional ones', async () => {
    await prepareExternalTransaction({
      ledgerClient: mockClient,
      commands: [{ CreateCommand: { templateId: 'pkg:Module:Template', createArguments: { foo: 'bar' } } }],
      userId: 'user-123',
      actAs: ['party1::fp', 'party2::fp'],
      synchronizerId: 'sync-123',
      hashingSchemeVersion: HASHING_SCHEME_VERSION,
    });

    expect(mockClient.interactiveSubmissionPrepare).toHaveBeenCalledWith({
      commands: [{ CreateCommand: { templateId: 'pkg:Module:Template', createArguments: { foo: 'bar' } } }],
      commandId: expect.any(String) as string,
      userId: 'user-123',
      actAs: ['party1::fp', 'party2::fp'],
      readAs: [],
      synchronizerId: 'sync-123',
      hashingSchemeVersion: HASHING_SCHEME_VERSION,
      verboseHashing: false,
      packageIdSelectionPreference: [],
    });
  });

  it('passes the optional parameters through', async () => {
    const optional = {
      readAs: ['read-party1::fp', 'read-party2::fp'],
      disclosedContracts: [
        {
          contractId: 'contract-123',
          templateId: 'pkg:Module:Template',
          createdEventBlob: 'blob-123',
          synchronizerId: 'sync-123',
        },
      ],
      verboseHashing: true,
      packageIdSelectionPreference: ['package-1', 'package-2'],
    };

    await prepareExternalTransaction({
      ledgerClient: mockClient,
      commands: COMMANDS,
      userId: 'user-123',
      actAs: ['party::fingerprint'],
      synchronizerId: 'sync-123',
      hashingSchemeVersion: HASHING_SCHEME_VERSION,
      ...optional,
    });

    expect(mockClient.interactiveSubmissionPrepare).toHaveBeenCalledWith(expect.objectContaining(optional));
  });
});
