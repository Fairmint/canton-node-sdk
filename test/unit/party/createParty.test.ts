import type { LedgerJsonApiClient } from '../../../src/clients/ledger-json-api';
import type { ValidatorApiClient } from '../../../src/clients/validator-api';
import { ApiError, NetworkError, OperationError, UnknownMutationOutcomeError } from '../../../src/core/errors';
import * as getAmuletsModule from '../../../src/utils/amulet/get-amulets-for-transfer';
import * as offersModule from '../../../src/utils/amulet/offers';
import * as preApproveModule from '../../../src/utils/amulet/pre-approve-transfers';
import { createParty } from '../../../src/utils/party/createParty';

// Mock dependencies
jest.mock('../../../src/utils/amulet/offers');
jest.mock('../../../src/utils/amulet/pre-approve-transfers');
jest.mock('../../../src/utils/amulet/get-amulets-for-transfer');

const PARTY = 'alice::fingerprint';
const VALIDATOR = 'validator::fingerprint';
const NOW = new Date('2026-01-01T00:00:00Z');

const createMockLedgerClient = (): jest.Mocked<LedgerJsonApiClient> =>
  ({
    getActiveContracts: jest.fn().mockResolvedValue([]),
    getPartyId: jest.fn().mockReturnValue(VALIDATOR),
  }) as unknown as jest.Mocked<LedgerJsonApiClient>;

function activeContract(contractId: string, template: string, createArgument: Record<string, unknown>): unknown {
  return {
    workflowId: '',
    contractEntry: {
      JsActiveContract: {
        createdEvent: {
          offset: 1,
          nodeId: 0,
          contractId,
          templateId: `package-id:${template}`,
          createArgument,
          createdEventBlob: '',
          interfaceViews: [],
          witnessParties: [PARTY],
          signatories: [PARTY],
          observers: [],
          createdAt: NOW.toISOString(),
          packageName: 'package',
          representativePackageId: 'package-id',
          acsDelta: true,
        },
        synchronizerId: 'synchronizer-1',
        reassignmentCounter: 0,
      },
    },
  };
}

const AMULET = activeContract('amulet-1', 'Splice.Amulet:Amulet', { owner: PARTY });
const PREAPPROVAL = activeContract('preapproval-1', 'Splice.AmuletRules:TransferPreapproval', { receiver: PARTY });
const EXPIRED = '2025-12-31T00:00:00Z';
const EXPIRED_PREAPPROVAL = activeContract('preapproval-0', 'Splice.AmuletRules:TransferPreapproval', {
  receiver: PARTY,
  expiresAt: EXPIRED,
});

function acceptedOffer(overrides: Record<string, unknown> = {}): unknown {
  return activeContract('accepted-1', 'Splice.Wallet.TransferOffer:AcceptedTransferOffer', {
    sender: VALIDATOR,
    receiver: PARTY,
    expiresAt: '2026-01-02T00:00:00Z',
    ...overrides,
  });
}
const ACCEPTED_OFFER = acceptedOffer();

function transferOffer(overrides: Record<string, unknown> = {}): unknown {
  return activeContract('offer-1', 'Splice.Wallet.TransferOffer:TransferOffer', {
    sender: VALIDATOR,
    receiver: PARTY,
    description: 'Welcome transfer for alice',
    expiresAt: '2026-01-02T00:00:00Z',
    ...overrides,
  });
}

const createMockValidatorClient = (): jest.Mocked<ValidatorApiClient> =>
  ({
    createUser: jest.fn().mockResolvedValue({
      party_id: 'alice::fingerprint',
      name: 'alice',
    }),
  }) as unknown as jest.Mocked<ValidatorApiClient>;

describe('createParty', () => {
  let mockLedgerClient: jest.Mocked<LedgerJsonApiClient>;
  let mockValidatorClient: jest.Mocked<ValidatorApiClient>;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers({ now: NOW });
    mockLedgerClient = createMockLedgerClient();
    mockValidatorClient = createMockValidatorClient();

    // Setup mock return values
    (offersModule.createTransferOffer as jest.Mock).mockResolvedValue('transfer-offer-contract-123');
    (offersModule.acceptTransferOffer as jest.Mock).mockResolvedValue({
      transaction: { updateId: 'update-123' },
    });
    (preApproveModule.preApproveTransfers as jest.Mock).mockResolvedValue({
      contractId: 'preapproval-contract-123',
      domainId: 'domain-123',
      amuletPaid: '0',
    });
    // Mock getAmuletsForTransfer to return amulets (simulating transfer settled)
    (getAmuletsModule.getAmuletsForTransfer as jest.Mock).mockResolvedValue([
      { contractId: 'amulet-123', templateId: 'Amulet', effectiveAmount: '100', owner: 'alice::fingerprint' },
    ]);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('creates party via validator API', async () => {
    const resultPromise = createParty({
      ledgerClient: mockLedgerClient,
      validatorClient: mockValidatorClient,
      partyName: 'alice',
      amount: '0',
    });

    const result = await resultPromise;

    expect(mockValidatorClient.createUser).toHaveBeenCalledWith({ name: 'alice' });
    expect(result.partyId).toBe('alice::fingerprint');
  });

  it('returns only partyId when amount is 0', async () => {
    const result = await createParty({
      ledgerClient: mockLedgerClient,
      validatorClient: mockValidatorClient,
      partyName: 'alice',
      amount: '0',
    });

    expect(result).toEqual({ partyId: 'alice::fingerprint' });
    expect(result.preapprovalContractId).toBeUndefined();
  });

  it('creates transfer offer and preapproval when amount > 0', async () => {
    const resultPromise = createParty({
      ledgerClient: mockLedgerClient,
      validatorClient: mockValidatorClient,
      partyName: 'alice',
      amount: '100',
    });

    // Allow the async operations to resolve (polling succeeds on first check since mock returns amulets)
    await jest.runAllTimersAsync();

    const result = await resultPromise;

    expect(offersModule.createTransferOffer).toHaveBeenCalledWith({
      ledgerClient: mockLedgerClient,
      receiverPartyId: 'alice::fingerprint',
      amount: '100',
      description: 'Welcome transfer for alice',
      commandId: expect.stringMatching(/^welcome-transfer-[0-9a-f]{64}$/),
    });

    expect(offersModule.acceptTransferOffer).toHaveBeenCalledWith({
      ledgerClient: mockLedgerClient,
      transferOfferContractId: 'transfer-offer-contract-123',
      acceptingPartyId: 'alice::fingerprint',
    });

    expect(preApproveModule.preApproveTransfers).toHaveBeenCalledWith(mockLedgerClient, mockValidatorClient, {
      receiverPartyId: 'alice::fingerprint',
    });

    expect(result.preapprovalContractId).toBe('preapproval-contract-123');
  });

  it('skips funding when amount is "0"', async () => {
    await createParty({
      ledgerClient: mockLedgerClient,
      validatorClient: mockValidatorClient,
      partyName: 'alice',
      amount: '0',
    });

    expect(offersModule.createTransferOffer).not.toHaveBeenCalled();
    expect(offersModule.acceptTransferOffer).not.toHaveBeenCalled();
    expect(preApproveModule.preApproveTransfers).not.toHaveBeenCalled();
  });

  it('throws error for invalid amount (NaN)', async () => {
    await expect(
      createParty({
        ledgerClient: mockLedgerClient,
        validatorClient: mockValidatorClient,
        partyName: 'alice',
        amount: 'invalid',
      })
    ).rejects.toThrow('Invalid amount: "invalid". Amount must be a valid non-negative number.');
  });

  it('throws error for negative amount', async () => {
    await expect(
      createParty({
        ledgerClient: mockLedgerClient,
        validatorClient: mockValidatorClient,
        partyName: 'alice',
        amount: '-10',
      })
    ).rejects.toThrow('Invalid amount: "-10". Amount must be a valid non-negative number.');
  });

  it('accepts decimal amount "100.5"', async () => {
    const resultPromise = createParty({
      ledgerClient: mockLedgerClient,
      validatorClient: mockValidatorClient,
      partyName: 'alice',
      amount: '100.5',
    });

    await jest.runAllTimersAsync();
    await resultPromise;

    expect(offersModule.createTransferOffer).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: '100.5',
      })
    );
  });

  it('uses partyName in transfer description', async () => {
    const resultPromise = createParty({
      ledgerClient: mockLedgerClient,
      validatorClient: mockValidatorClient,
      partyName: 'bob',
      amount: '50',
    });

    await jest.runAllTimersAsync();
    await resultPromise;

    expect(offersModule.createTransferOffer).toHaveBeenCalledWith(
      expect.objectContaining({
        description: 'Welcome transfer for bob',
      })
    );
  });

  describe('when an earlier call failed part way', () => {
    async function createAlice(): Promise<unknown> {
      const result = createParty({
        ledgerClient: mockLedgerClient,
        validatorClient: mockValidatorClient,
        partyName: 'alice',
        amount: '100',
      }).catch((error: unknown) => error);
      await jest.runAllTimersAsync();
      return result;
    }

    it('sends one offer when the first call timed out waiting for the transfer to settle', async () => {
      const amulets = jest.mocked(getAmuletsModule.getAmuletsForTransfer);
      amulets.mockResolvedValue([]);
      await expect(createAlice()).resolves.toMatchObject({
        message: `Timeout waiting for transfer to settle for party ${PARTY}`,
      });

      mockLedgerClient.getActiveContracts.mockResolvedValue([ACCEPTED_OFFER] as never);
      amulets
        .mockResolvedValueOnce([])
        .mockResolvedValue([{ contractId: 'amulet-1', templateId: 'Amulet', effectiveAmount: '100', owner: PARTY }]);
      await expect(createAlice()).resolves.toEqual({
        partyId: PARTY,
        preapprovalContractId: 'preapproval-contract-123',
      });

      expect(offersModule.createTransferOffer).toHaveBeenCalledTimes(1);
      expect(offersModule.acceptTransferOffer).toHaveBeenCalledTimes(1);
    });

    it('sends one offer when the first call failed to create the preapproval', async () => {
      jest.mocked(preApproveModule.preApproveTransfers).mockRejectedValueOnce(new Error('preapproval failed'));
      await expect(createAlice()).resolves.toMatchObject({ message: 'preapproval failed' });

      mockLedgerClient.getActiveContracts.mockResolvedValue([AMULET] as never);
      await expect(createAlice()).resolves.toMatchObject({ preapprovalContractId: 'preapproval-contract-123' });

      expect(offersModule.createTransferOffer).toHaveBeenCalledTimes(1);
      expect(preApproveModule.preApproveTransfers).toHaveBeenCalledTimes(2);
    });

    it('repeats the same command id when an offer whose answer was lost is not on the ledger yet', async () => {
      const lost = new UnknownMutationOutcomeError(
        { method: 'POST', endpoint: 'http://ledger.test/submit', attempts: 1 },
        new NetworkError('no response')
      );
      const duplicate = new ApiError('HTTP 409: DUPLICATE_COMMAND', 409);
      const offers = jest.mocked(offersModule.createTransferOffer);
      offers.mockRejectedValueOnce(lost).mockRejectedValueOnce(duplicate);

      await expect(createAlice()).resolves.toBe(lost);
      await expect(createAlice()).resolves.toBe(duplicate);
      mockLedgerClient.getActiveContracts.mockResolvedValue([transferOffer()] as never);
      await expect(createAlice()).resolves.toMatchObject({ preapprovalContractId: 'preapproval-contract-123' });

      expect(offers).toHaveBeenCalledTimes(2);
      const [first, second] = offers.mock.calls.map(([params]) => params.commandId);
      expect(second).toBe(first);
      expect(offersModule.acceptTransferOffer).toHaveBeenCalledTimes(1);
      expect(offersModule.acceptTransferOffer).toHaveBeenCalledWith(
        expect.objectContaining({ transferOfferContractId: 'offer-1' })
      );
    });

    it('uses another command id for another party', async () => {
      await createAlice();
      mockValidatorClient.createUser.mockResolvedValue({ party_id: 'bob::fingerprint' });
      await createAlice();

      const [alice, bob] = jest.mocked(offersModule.createTransferOffer).mock.calls.map(([params]) => params.commandId);
      expect(bob).not.toBe(alice);
    });

    it('accepts the open welcome offer instead of making another', async () => {
      mockLedgerClient.getActiveContracts.mockResolvedValue([transferOffer()] as never);

      await expect(createAlice()).resolves.toMatchObject({ preapprovalContractId: 'preapproval-contract-123' });

      expect(offersModule.createTransferOffer).not.toHaveBeenCalled();
      expect(offersModule.acceptTransferOffer).toHaveBeenCalledWith(
        expect.objectContaining({ transferOfferContractId: 'offer-1', acceptingPartyId: PARTY })
      );
    });

    it('returns an existing preapproval without moving any funds', async () => {
      mockLedgerClient.getActiveContracts.mockResolvedValue([AMULET, PREAPPROVAL] as never);

      await expect(createAlice()).resolves.toEqual({ partyId: PARTY, preapprovalContractId: 'preapproval-1' });

      expect(offersModule.createTransferOffer).not.toHaveBeenCalled();
      expect(offersModule.acceptTransferOffer).not.toHaveBeenCalled();
      expect(preApproveModule.preApproveTransfers).not.toHaveBeenCalled();
    });

    it.each([
      ['has expired', transferOffer({ expiresAt: EXPIRED })],
      ['was accepted but expired before it was paid', acceptedOffer({ expiresAt: EXPIRED })],
      ['was accepted but comes from another party', acceptedOffer({ sender: 'mallory::fingerprint' })],
      ['is not the welcome offer', transferOffer({ description: 'something else' })],
      ['copies its description but comes from another party', transferOffer({ sender: 'mallory::fingerprint' })],
      ['is made to another party', transferOffer({ receiver: 'bob::fingerprint' })],
    ])('makes a new offer when the open one %s', async (_case, offer) => {
      mockLedgerClient.getActiveContracts.mockResolvedValue([offer] as never);

      await createAlice();

      expect(offersModule.createTransferOffer).toHaveBeenCalledTimes(1);
      expect(offersModule.acceptTransferOffer).toHaveBeenCalledWith(
        expect.objectContaining({ transferOfferContractId: 'transfer-offer-contract-123' })
      );
    });

    it('replaces an expired preapproval without sending the welcome transfer again', async () => {
      mockLedgerClient.getActiveContracts.mockResolvedValue([EXPIRED_PREAPPROVAL] as never);

      await expect(createAlice()).resolves.toMatchObject({ preapprovalContractId: 'preapproval-contract-123' });

      expect(offersModule.createTransferOffer).not.toHaveBeenCalled();
      expect(preApproveModule.preApproveTransfers).toHaveBeenCalledTimes(1);
    });

    it('returns the usable preapproval when an expired one is still on the ledger', async () => {
      mockLedgerClient.getActiveContracts.mockResolvedValue([EXPIRED_PREAPPROVAL, PREAPPROVAL] as never);

      await expect(createAlice()).resolves.toMatchObject({ preapprovalContractId: 'preapproval-1' });
    });

    it('sends nothing, and says so, when the check is not permitted', async () => {
      const cause = new ApiError('HTTP 403: PERMISSION_DENIED', 403);
      mockLedgerClient.getActiveContracts.mockRejectedValue(cause);

      const error = await createAlice();

      expect(error).toBeInstanceOf(OperationError);
      expect(error).toMatchObject({
        code: 'PARTY_CREATION_FAILED',
        message: expect.stringMatching(/^Not sending the welcome transfer.*CanReadAs.*HTTP 403: PERMISSION_DENIED/),
        context: { partyId: PARTY },
        cause,
      });
      expect(offersModule.createTransferOffer).not.toHaveBeenCalled();
      expect(offersModule.acceptTransferOffer).not.toHaveBeenCalled();
    });
  });
});
