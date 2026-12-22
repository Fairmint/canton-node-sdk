import type { LedgerJsonApiClient } from '../../../src/clients/ledger-json-api';
import { getAmuletsForTransfer } from '../../../src/utils/amulet/get-amulets-for-transfer';

interface MockActiveContract {
  contractEntry: {
    JsActiveContract: {
      synchronizerId: string;
      reassignmentCounter: number;
      createdEvent: {
        offset: number;
        nodeId: number;
        contractId: string;
        templateId: string;
        contractKey: string | null;
        createArgument: Record<string, unknown>;
        createdEventBlob: string;
        interfaceViews: string[];
        witnessParties: string[];
        signatories: string[];
        observers: string[];
        createdAt: string;
        packageName: string;
      };
    };
  };
}

const createMockLedgerClient = (activeContracts: unknown[]): LedgerJsonApiClient =>
  ({
    getActiveContracts: jest.fn().mockResolvedValue(activeContracts),
  }) as unknown as LedgerJsonApiClient;

const createJsActiveContract = (
  contractId: string,
  templateId: string,
  owner: string,
  amount: string | number
): MockActiveContract => ({
  contractEntry: {
    JsActiveContract: {
      synchronizerId: 'sync-1',
      reassignmentCounter: 0,
      createdEvent: {
        offset: 1,
        nodeId: 1,
        contractId,
        templateId,
        contractKey: null,
        createArgument: {
          owner,
          amount: { initialAmount: amount },
        },
        createdEventBlob: `blob-${contractId}`,
        interfaceViews: [],
        witnessParties: [owner],
        signatories: [owner],
        observers: [],
        createdAt: '2026-01-01T00:00:00Z',
        packageName: 'test-package',
      },
    },
  },
});

const createRewardCoupon = (
  templateId: string,
  contractId: string,
  beneficiary: string,
  amount: string
): MockActiveContract => ({
  contractEntry: {
    JsActiveContract: {
      synchronizerId: 'sync-1',
      reassignmentCounter: 0,
      createdEvent: {
        offset: 1,
        nodeId: 1,
        contractId,
        templateId,
        contractKey: null,
        createArgument: {
          beneficiary,
          amount,
        },
        createdEventBlob: `blob-${contractId}`,
        interfaceViews: [],
        witnessParties: [beneficiary],
        signatories: [beneficiary],
        observers: [],
        createdAt: '2026-01-01T00:00:00Z',
        packageName: 'test-package',
      },
    },
  },
});

describe('getAmuletsForTransfer', () => {
  describe('basic functionality', () => {
    it('returns amulets owned by the sender party', async () => {
      const mockClient = createMockLedgerClient([
        createJsActiveContract('amulet-1', 'pkg:Splice.Amulet:Amulet', 'alice::fp', '100'),
      ]);

      const result = await getAmuletsForTransfer({
        jsonApiClient: mockClient,
        readAs: ['alice::fp'],
      });

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        contractId: 'amulet-1',
        templateId: 'pkg:Splice.Amulet:Amulet',
        effectiveAmount: '100',
        owner: 'alice::fp',
      });
    });

    it('returns empty array when readAs is not provided', async () => {
      const mockClient = createMockLedgerClient([]);

      const result = await getAmuletsForTransfer({
        jsonApiClient: mockClient,
      });

      expect(result).toEqual([]);
    });

    it('returns empty array when readAs is empty', async () => {
      const mockClient = createMockLedgerClient([]);

      const result = await getAmuletsForTransfer({
        jsonApiClient: mockClient,
        readAs: [],
      });

      expect(result).toEqual([]);
    });

    it('returns empty array when no amulets found', async () => {
      const mockClient = createMockLedgerClient([]);

      const result = await getAmuletsForTransfer({
        jsonApiClient: mockClient,
        readAs: ['alice::fp'],
      });

      expect(result).toEqual([]);
    });
  });

  describe('filtering', () => {
    it('filters out amulets not owned by sender', async () => {
      const mockClient = createMockLedgerClient([
        createJsActiveContract('amulet-1', 'pkg:Splice.Amulet:Amulet', 'alice::fp', '100'),
        createJsActiveContract('amulet-2', 'pkg:Splice.Amulet:Amulet', 'bob::fp', '200'),
      ]);

      const result = await getAmuletsForTransfer({
        jsonApiClient: mockClient,
        readAs: ['alice::fp'],
      });

      expect(result).toHaveLength(1);
      expect(result[0]?.contractId).toBe('amulet-1');
    });

    it('filters out amulets with zero or negative amounts', async () => {
      const mockClient = createMockLedgerClient([
        createJsActiveContract('amulet-1', 'pkg:Splice.Amulet:Amulet', 'alice::fp', '100'),
        createJsActiveContract('amulet-2', 'pkg:Splice.Amulet:Amulet', 'alice::fp', '0'),
        createJsActiveContract('amulet-3', 'pkg:Splice.Amulet:Amulet', 'alice::fp', '-50'),
      ]);

      const result = await getAmuletsForTransfer({
        jsonApiClient: mockClient,
        readAs: ['alice::fp'],
      });

      expect(result).toHaveLength(1);
      expect(result[0]?.contractId).toBe('amulet-1');
    });

    it('filters out LockedAmulet contracts', async () => {
      const mockClient = createMockLedgerClient([
        createJsActiveContract('amulet-1', 'pkg:Splice.Amulet:Amulet', 'alice::fp', '100'),
        createJsActiveContract('amulet-2', 'pkg:Splice.Amulet:LockedAmulet', 'alice::fp', '200'),
      ]);

      const result = await getAmuletsForTransfer({
        jsonApiClient: mockClient,
        readAs: ['alice::fp'],
      });

      expect(result).toHaveLength(1);
      expect(result[0]?.contractId).toBe('amulet-1');
    });
  });

  describe('sorting', () => {
    it('sorts amulets by amount descending (largest first)', async () => {
      const mockClient = createMockLedgerClient([
        createJsActiveContract('amulet-small', 'pkg:Splice.Amulet:Amulet', 'alice::fp', '50'),
        createJsActiveContract('amulet-large', 'pkg:Splice.Amulet:Amulet', 'alice::fp', '500'),
        createJsActiveContract('amulet-medium', 'pkg:Splice.Amulet:Amulet', 'alice::fp', '150'),
      ]);

      const result = await getAmuletsForTransfer({
        jsonApiClient: mockClient,
        readAs: ['alice::fp'],
      });

      expect(result).toHaveLength(3);
      expect(result[0]?.contractId).toBe('amulet-large');
      expect(result[1]?.contractId).toBe('amulet-medium');
      expect(result[2]?.contractId).toBe('amulet-small');
    });
  });

  describe('includeAllTransferInputs', () => {
    it('queries only the Amulet template by default', async () => {
      const mockClient = createMockLedgerClient([]);

      await getAmuletsForTransfer({ jsonApiClient: mockClient, readAs: ['alice::fp'] });

      expect(mockClient.getActiveContracts).toHaveBeenCalledWith({
        parties: ['alice::fp'],
        templateIds: ['#splice-amulet:Splice.Amulet:Amulet'],
      });
    });

    it.each(['AppRewardCoupon', 'ValidatorRewardCoupon'])(
      'includes %s when includeAllTransferInputs is true',
      async (coupon) => {
        const templateId = `pkg:Splice.Amulet:${coupon}`;
        const mockClient = createMockLedgerClient([
          createJsActiveContract('amulet-1', 'pkg:Splice.Amulet:Amulet', 'alice::fp', '100'),
          createRewardCoupon(templateId, 'coupon-1', 'alice::fp', '50'),
        ]);

        const result = await getAmuletsForTransfer({
          jsonApiClient: mockClient,
          readAs: ['alice::fp'],
          includeAllTransferInputs: true,
        });

        expect(result).toHaveLength(2);
        expect(result[1]).toEqual({ contractId: 'coupon-1', templateId, effectiveAmount: '50', owner: 'alice::fp' });
      }
    );

    it('queries correct template IDs when includeAllTransferInputs is true', async () => {
      const mockClient = createMockLedgerClient([]);
      const spy = jest.spyOn(mockClient, 'getActiveContracts' as never);

      await getAmuletsForTransfer({
        jsonApiClient: mockClient,
        readAs: ['alice::fp'],
        includeAllTransferInputs: true,
      });

      expect(spy).toHaveBeenCalledWith({
        parties: ['alice::fp'],
        templateIds: [
          '#splice-amulet:Splice.Amulet:Amulet',
          '#splice-amulet:Splice.Amulet:AppRewardCoupon',
          '#splice-amulet:Splice.Amulet:ValidatorRewardCoupon',
        ],
      });
    });
  });

  describe('numeric amount handling', () => {
    it('handles numeric initialAmount in nested amount object', async () => {
      const mockClient = createMockLedgerClient([
        createJsActiveContract('amulet-1', 'pkg:Splice.Amulet:Amulet', 'alice::fp', 100.5),
      ]);

      const result = await getAmuletsForTransfer({
        jsonApiClient: mockClient,
        readAs: ['alice::fp'],
      });

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        contractId: 'amulet-1',
        templateId: 'pkg:Splice.Amulet:Amulet',
        effectiveAmount: '100.5',
        owner: 'alice::fp',
      });
    });

    it('handles mixed string and numeric amounts correctly', async () => {
      const mockClient = createMockLedgerClient([
        createJsActiveContract('amulet-string', 'pkg:Splice.Amulet:Amulet', 'alice::fp', '200'),
        createJsActiveContract('amulet-numeric', 'pkg:Splice.Amulet:Amulet', 'alice::fp', 150),
      ]);

      const result = await getAmuletsForTransfer({
        jsonApiClient: mockClient,
        readAs: ['alice::fp'],
      });

      expect(result).toHaveLength(2);
      expect(result[0]?.contractId).toBe('amulet-string');
      expect(result[0]?.effectiveAmount).toBe('200');
      expect(result[1]?.contractId).toBe('amulet-numeric');
      expect(result[1]?.effectiveAmount).toBe('150');
    });
  });

  describe('edge cases', () => {
    it('handles non-array response gracefully', async () => {
      const mockClient = createMockLedgerClient(null as unknown as unknown[]);

      const result = await getAmuletsForTransfer({
        jsonApiClient: mockClient,
        readAs: ['alice::fp'],
      });

      expect(result).toEqual([]);
    });

    it('skips contracts with missing required fields', async () => {
      const mockClient = createMockLedgerClient([
        createJsActiveContract('amulet-1', 'pkg:Splice.Amulet:Amulet', 'alice::fp', '100'),
        {
          contractEntry: {
            JsActiveContract: {
              createdEvent: {
                // Missing contractId
                templateId: 'pkg:Splice.Amulet:Amulet',
                createArgument: { owner: 'alice::fp', amount: { initialAmount: '50' } },
              },
            },
          },
        },
      ]);

      const result = await getAmuletsForTransfer({
        jsonApiClient: mockClient,
        readAs: ['alice::fp'],
      });

      expect(result).toHaveLength(1);
      expect(result[0]?.contractId).toBe('amulet-1');
    });
  });
});
