import {
  buildExternalPartyId,
  fingerprintEd25519PublicKey,
  encodeCantonPublicKey,
} from '@fairmint/canton-protocol/party';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import type { LedgerJsonApiClient } from '../../../src/clients/ledger-json-api';
import { ApiError, NetworkError, OperationErrorCode, ValidationError } from '../../../src/core/errors';
import {
  CantonEd25519SigningPurpose,
  createExternalPartyWithEd25519Signer,
  executeExternalTransactionWithEd25519Signer,
  ExternalPartyOnboardingError,
  ExternalPartyPostAllocationError,
  ExternalTransactionSubmissionError,
  MAX_CANTON_ED25519_SIGNING_REQUEST_TTL_MS,
  signAndVerifyCantonEd25519Payload,
  type CantonEd25519Signature,
  type CantonEd25519Signer,
  type CantonEd25519SigningRequest,
  type NonEmptyPrepareExternalTransactionCommands,
} from '../../../src/utils/external-signing';
import { REFUSED_SIGNATURES } from './fixtures/hash-signatures';
import {
  DISHONEST_PREPARE_ANSWERS,
  honestPrepareAnswer,
  type PrepareAnswer,
  type PrepareRequestLike,
} from './fixtures/prepared-transactions';
import {
  generatedTopologyAnswer,
  type GeneratedTopologyAnswer,
  PERMISSION,
  testParticipantUid,
} from './fixtures/topology';

const SYNCHRONIZER_ID = `global-domain::1220${'cd'.repeat(32)}`;
// A 34-byte Canton hash, signed directly through signAndVerifyCantonEd25519Payload.
const MULTI_HASH_HEX = `1220${'11'.repeat(32)}`;
const LOCAL_PARTICIPANT_UID = testParticipantUid('participant1', 0xd4);
// A prepared-transaction hash is 32 bytes (SHA-256, no multihash prefix), signed directly through the signer helper.
const PREPARED_HASH_HEX = '5a'.repeat(32);
const NOW_MS = Date.parse('2026-07-09T12:00:00.000Z');
const ARCHIVE_COMMANDS = [
  {
    ExerciseCommand: {
      templateId: '#pkg:Module:Template',
      contractId: 'contract-1',
      choice: 'Archive',
      choiceArgument: {},
    },
  },
] as const satisfies NonEmptyPrepareExternalTransactionCommands;

interface SigningFixture {
  readonly privateKey: KeyObject;
  readonly publicKeyBase64: string;
  readonly publicKeyDerBase64: string;
  readonly publicKeyFingerprint: string;
  readonly partyId: string;
  /** The topology the mock participant generates for `partyId` on {@link LOCAL_PARTICIPANT_UID}. */
  readonly topology: GeneratedTopologyAnswer;
  readonly signer: CantonEd25519Signer;
  readonly signCantonPayload: jest.MockedFunction<CantonEd25519Signer['signCantonPayload']>;
}

function createSigningFixture(): SigningFixture {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyDer = Buffer.from(publicKey.export({ format: 'der', type: 'spki' }));
  const publicKeyBase64 = publicKeyDer.subarray(-32).toString('base64');
  const publicKeyFingerprint = fingerprintEd25519PublicKey(publicKeyBase64);
  const partyId = buildExternalPartyId('external-test', publicKeyFingerprint);
  const signCantonPayload = jest.fn(async (request: CantonEd25519SigningRequest): Promise<CantonEd25519Signature> => ({
    signatureHex: sign(null, Buffer.from(request.payloadHex, 'hex'), privateKey).toString('hex'),
  }));
  return {
    privateKey,
    publicKeyBase64,
    publicKeyFingerprint,
    publicKeyDerBase64: publicKeyDer.toString('base64'),
    partyId,
    topology: generatedTopologyAnswer({
      partyId,
      publicKeyDerBase64: publicKeyDer.toString('base64'),
      participants: [{ participantUid: LOCAL_PARTICIPANT_UID }],
    }),
    signer: { publicKeyBase64, signCantonPayload },
    signCantonPayload,
  };
}

function createMockLedgerClient(fixture: SigningFixture): jest.Mocked<LedgerJsonApiClient> {
  const client = Object.create(null) as jest.Mocked<LedgerJsonApiClient>;
  client.getParticipantId = jest.fn().mockResolvedValue({ participantId: LOCAL_PARTICIPANT_UID });
  client.generateExternalPartyTopology = jest.fn().mockResolvedValue(fixture.topology);
  client.allocateExternalParty = jest.fn().mockResolvedValue({ partyId: fixture.partyId });
  client.getPartyDetails = jest.fn().mockResolvedValue({
    partyDetails: { party: fixture.partyId, isLocal: true },
  });
  client.getConnectedSynchronizers = jest.fn().mockResolvedValue({
    connectedSynchronizers: [{ synchronizerId: SYNCHRONIZER_ID, permission: 'SUBMISSION' }],
  });
  // An honest participant: it prepares exactly what was requested.
  client.interactiveSubmissionPrepare = jest.fn(async (request: PrepareRequestLike) =>
    honestPrepareAnswer(request)
  ) as unknown as jest.Mocked<LedgerJsonApiClient>['interactiveSubmissionPrepare'];
  client.interactiveSubmissionExecuteAndWait = jest.fn().mockResolvedValue({ updateId: 'update-123' });
  client.getApiUrl = jest.fn().mockReturnValue('https://ledger.example.test');
  client.makePostRequest = jest.fn();
  return client;
}

describe('Canton Ed25519 external signing orchestration', (): void => {
  it('prepares, signs, independently verifies, allocates, and reconciles an external party', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);

    const result = await createExternalPartyWithEd25519Signer({
      ledgerClient,
      synchronizerId: SYNCHRONIZER_ID,
      partyHint: 'external-test',
      signer: fixture.signer,
      readinessDelaysMs: [0],
      requestTtlMs: 60_000,
      now: () => NOW_MS,
      signingContext: { provider: 'test-provider', managed: false, attempt: 1 },
    });

    expect(fixture.signCantonPayload).toHaveBeenCalledWith(
      {
        purpose: CantonEd25519SigningPurpose.EXTERNAL_PARTY_TOPOLOGY,
        operationId: fixture.partyId,
        partyId: fixture.partyId,
        publicKeyBase64: encodeCantonPublicKey(fixture.publicKeyBase64),
        publicKeyFingerprint: fixture.publicKeyFingerprint,
        synchronizerId: SYNCHRONIZER_ID,
        payloadHex: fixture.topology.multiHashHex,
        payloadBase64: fixture.topology.multiHash,
        issuedAt: '2026-07-09T12:00:00.000Z',
        expiresAt: '2026-07-09T12:01:00.000Z',
        context: { provider: 'test-provider', managed: false, attempt: 1 },
      },
      { signal: expect.any(AbortSignal) as AbortSignal }
    );
    expect(ledgerClient.allocateExternalParty).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      partyId: fixture.partyId,
      publicKeyFingerprint: fixture.publicKeyFingerprint,
      alreadyExisted: false,
      status: { state: 'ready', exists: true, ready: true },
    });
  });

  it('forwards userId to allocation', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);

    await createExternalPartyWithEd25519Signer({
      ledgerClient,
      synchronizerId: SYNCHRONIZER_ID,
      partyHint: 'external-test',
      signer: fixture.signer,
      userId: 'wallet-server',
      readinessDelaysMs: [0],
      requestTtlMs: 60_000,
      now: () => NOW_MS,
    });

    expect(ledgerClient.allocateExternalParty).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'wallet-server' })
    );
  });

  it('rejects an invalid userId as a plain ValidationError before the signer or the ledger runs', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);

    const result = createExternalPartyWithEd25519Signer({
      ledgerClient,
      synchronizerId: SYNCHRONIZER_ID,
      partyHint: 'external-test',
      signer: fixture.signer,
      userId: 'wallet server',
      readinessDelaysMs: [0],
    });

    await expect(result).rejects.toBeInstanceOf(ValidationError);
    await expect(result).rejects.not.toBeInstanceOf(ExternalPartyOnboardingError);
    expect(fixture.signCantonPayload).not.toHaveBeenCalled();
    expect(ledgerClient.generateExternalPartyTopology).not.toHaveBeenCalled();
    expect(ledgerClient.allocateExternalParty).not.toHaveBeenCalled();
    expect(ledgerClient.getPartyDetails).not.toHaveBeenCalled();
  });

  it('grants CanActAs to userId on an already-existing party (the default allowAlreadyExists path)', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);
    ledgerClient.allocateExternalParty.mockRejectedValueOnce(
      new ApiError('already exists', 409, 'Conflict', { code: 'ALREADY_EXISTS' })
    );
    ledgerClient.listUserRights = jest.fn().mockResolvedValue({ rights: [] });
    ledgerClient.grantUserRights = jest.fn().mockResolvedValue({ newlyGrantedRights: [] });

    const created = await createExternalPartyWithEd25519Signer({
      ledgerClient,
      synchronizerId: SYNCHRONIZER_ID,
      partyHint: 'external-test',
      signer: fixture.signer,
      userId: 'wallet-server',
      readinessDelaysMs: [0],
      requestTtlMs: 60_000,
      now: () => NOW_MS,
    });

    expect(created.alreadyExisted).toBe(true);
    expect(ledgerClient.grantUserRights).toHaveBeenCalledWith({
      userId: 'wallet-server',
      identityProviderId: '',
      rights: [{ kind: { CanActAs: { value: { party: fixture.partyId } } } }],
    });
  });

  it('rejects a signer response that does not verify before allocating or executing', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const other = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);
    fixture.signCantonPayload.mockImplementation(async (request) => ({
      signatureBase64: sign(null, Buffer.from(request.payloadHex, 'hex'), other.privateKey).toString('base64'),
    }));

    await expect(
      createExternalPartyWithEd25519Signer({
        ledgerClient,
        synchronizerId: SYNCHRONIZER_ID,
        partyHint: 'external-test',
        signer: fixture.signer,
        waitForReady: false,
      })
    ).rejects.toThrow('External Canton signer returned an invalid Ed25519 signature');
    expect(ledgerClient.allocateExternalParty.mock.calls).toHaveLength(0);
    expect(ledgerClient.makePostRequest.mock.calls).toHaveLength(0);
  });

  it('never asks the signer for a topology the participant generated other than requested', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);
    ledgerClient.getParticipantId.mockResolvedValueOnce({ participantId: testParticipantUid('participant2', 0x02) });

    await expect(
      createExternalPartyWithEd25519Signer({
        ledgerClient,
        synchronizerId: SYNCHRONIZER_ID,
        partyHint: 'external-test',
        signer: fixture.signer,
        waitForReady: false,
      })
    ).rejects.toThrow('does not match the requested external-party onboarding');
    expect(fixture.signCantonPayload).not.toHaveBeenCalled();
    expect(ledgerClient.allocateExternalParty.mock.calls).toHaveLength(0);
  });

  it('never asks the signer for a topology of another party hint than the one requested', async (): Promise<void> => {
    // The participant answers external-test::<this key> (self-consistent, matching multi-hash) to a request for treasury.
    const fixture = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);

    const result = createExternalPartyWithEd25519Signer({
      ledgerClient,
      synchronizerId: SYNCHRONIZER_ID,
      partyHint: 'treasury',
      signer: fixture.signer,
      waitForReady: false,
    });

    await expect(result).rejects.toThrow('Canton topology generation response party ID is not the requested party');
    await expect(result).rejects.toMatchObject({
      context: {
        expectedPartyId: buildExternalPartyId('treasury', fixture.publicKeyFingerprint),
        partyId: fixture.partyId,
      },
    });
    expect(fixture.signCantonPayload).not.toHaveBeenCalled();
    expect(ledgerClient.allocateExternalParty.mock.calls).toHaveLength(0);
  });

  it("never asks the signer to sign a participant multi-hash that is not the topology's", async (): Promise<void> => {
    const fixture = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);
    ledgerClient.generateExternalPartyTopology.mockResolvedValueOnce({
      ...fixture.topology,
      multiHash: Buffer.from(MULTI_HASH_HEX, 'hex').toString('base64'),
    });

    await expect(
      createExternalPartyWithEd25519Signer({
        ledgerClient,
        synchronizerId: SYNCHRONIZER_ID,
        partyHint: 'external-test',
        signer: fixture.signer,
        waitForReady: false,
      })
    ).rejects.toThrow('multiHash is not the multi-hash of its topology transactions');
    expect(fixture.signCantonPayload).not.toHaveBeenCalled();
    expect(ledgerClient.allocateExternalParty.mock.calls).toHaveLength(0);
  });

  it.each([
    ['a 34-byte Canton hash', MULTI_HASH_HEX],
    ['a 32-byte prepared-transaction hash', PREPARED_HASH_HEX],
  ])('returns a signature over %s that verifies', async (_name, payloadHex): Promise<void> => {
    const fixture = createSigningFixture();

    const signed = await signAndVerifyCantonEd25519Payload({
      signer: fixture.signer,
      purpose: CantonEd25519SigningPurpose.INTERACTIVE_SUBMISSION,
      operationId: 'operation-1',
      partyId: fixture.partyId,
      synchronizerId: SYNCHRONIZER_ID,
      payloadHex: payloadHex.toUpperCase(),
    });

    expect(signed.request.payloadHex).toBe(payloadHex);
    expect(signed.signatureBase64).toBe(
      sign(null, Buffer.from(payloadHex, 'hex'), fixture.privateKey).toString('base64')
    );
  });

  it.each(REFUSED_SIGNATURES)('refuses a signer response $name', async (refusal): Promise<void> => {
    const fixture = createSigningFixture();
    const other = createSigningFixture();
    fixture.signCantonPayload.mockImplementation(async (request) => ({
      signatureBase64: refusal.make({
        valid: sign(null, Buffer.from(request.payloadHex, 'hex'), fixture.privateKey).toString('base64'),
        otherKey: sign(null, Buffer.from(request.payloadHex, 'hex'), other.privateKey).toString('base64'),
      }),
    }));

    const signed = signAndVerifyCantonEd25519Payload({
      signer: fixture.signer,
      purpose: CantonEd25519SigningPurpose.INTERACTIVE_SUBMISSION,
      operationId: 'operation-1',
      partyId: fixture.partyId,
      synchronizerId: SYNCHRONIZER_ID,
      payloadHex: PREPARED_HASH_HEX,
    });

    // The signer's output is normalized to 64 bytes first, so a malformed one never reaches verification.
    await expect(signed).rejects.toThrow(
      new ValidationError(
        refusal.kind === 'bad'
          ? 'External Canton signer returned an invalid Ed25519 signature'
          : 'External Canton signer must return a 64-byte Ed25519 signature'
      )
    );
  });

  it.each([
    ['16 bytes', 'ab'.repeat(16)],
    ['33 bytes', 'ab'.repeat(33)],
    ['34 bytes without the 1220 prefix', `1221${'ab'.repeat(32)}`],
    ['not hex', 'zz'.repeat(32)],
  ])('refuses a payload of %s before calling the signer', async (_name, payloadHex): Promise<void> => {
    const fixture = createSigningFixture();

    await expect(
      signAndVerifyCantonEd25519Payload({
        signer: fixture.signer,
        purpose: CantonEd25519SigningPurpose.INTERACTIVE_SUBMISSION,
        operationId: 'operation-1',
        partyId: fixture.partyId,
        synchronizerId: SYNCHRONIZER_ID,
        payloadHex,
      })
    ).rejects.toThrow('payloadHex must be a Canton hash (34 bytes, 1220…) or a prepared-transaction hash (32 bytes)');
    expect(fixture.signCantonPayload).not.toHaveBeenCalled();
  });

  it('rejects signing-request TTLs above the security bound before calling the signer', async (): Promise<void> => {
    const fixture = createSigningFixture();

    await expect(
      signAndVerifyCantonEd25519Payload({
        signer: fixture.signer,
        purpose: CantonEd25519SigningPurpose.EXTERNAL_PARTY_TOPOLOGY,
        operationId: fixture.partyId,
        partyId: fixture.partyId,
        synchronizerId: SYNCHRONIZER_ID,
        payloadHex: MULTI_HASH_HEX,
        requestTtlMs: MAX_CANTON_ED25519_SIGNING_REQUEST_TTL_MS + 1,
      })
    ).rejects.toThrow('requestTtlMs must be a positive safe integer');
    expect(fixture.signCantonPayload.mock.calls).toHaveLength(0);
  });

  it('rejects a signature that returns after its request expires', async (): Promise<void> => {
    const fixture = createSigningFixture();
    let now = NOW_MS;
    fixture.signCantonPayload.mockImplementation(async (request) => {
      now = NOW_MS + 1_000;
      return {
        signatureHex: sign(null, Buffer.from(request.payloadHex, 'hex'), fixture.privateKey).toString('hex'),
      };
    });

    await expect(
      signAndVerifyCantonEd25519Payload({
        signer: fixture.signer,
        purpose: CantonEd25519SigningPurpose.EXTERNAL_PARTY_TOPOLOGY,
        operationId: fixture.partyId,
        partyId: fixture.partyId,
        synchronizerId: SYNCHRONIZER_ID,
        payloadHex: MULTI_HASH_HEX,
        requestTtlMs: 1_000,
        now: () => now,
      })
    ).rejects.toThrow('signing request expired before the signer completed');
  });

  it('aborts a signer that does not settle before the request deadline', async (): Promise<void> => {
    const fixture = createSigningFixture();
    let signerSignal: AbortSignal | undefined;
    fixture.signCantonPayload.mockImplementation(
      async (_request, options) =>
        new Promise<CantonEd25519Signature>(() => {
          signerSignal = options?.signal;
        })
    );

    await expect(
      signAndVerifyCantonEd25519Payload({
        signer: fixture.signer,
        purpose: CantonEd25519SigningPurpose.EXTERNAL_PARTY_TOPOLOGY,
        operationId: fixture.partyId,
        partyId: fixture.partyId,
        synchronizerId: SYNCHRONIZER_ID,
        payloadHex: MULTI_HASH_HEX,
        requestTtlMs: 10,
      })
    ).rejects.toThrow('signing request expired before the signer completed');
    expect(signerSignal?.aborted).toBe(true);
  });

  it('does not invoke a signer when its request is aborted before the queued call starts', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const controller = new AbortController();
    const signed = signAndVerifyCantonEd25519Payload({
      signer: fixture.signer,
      purpose: CantonEd25519SigningPurpose.EXTERNAL_PARTY_TOPOLOGY,
      operationId: fixture.partyId,
      partyId: fixture.partyId,
      synchronizerId: SYNCHRONIZER_ID,
      payloadHex: MULTI_HASH_HEX,
      signal: controller.signal,
    });

    controller.abort();

    await expect(signed).rejects.toThrow('signing request was aborted');
    expect(fixture.signCantonPayload).not.toHaveBeenCalled();
  });

  it('preserves a synchronous signer result that settles before external abort', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const controller = new AbortController();
    fixture.signCantonPayload.mockImplementation((request) => {
      queueMicrotask(() => controller.abort());
      return {
        signatureHex: sign(null, Buffer.from(request.payloadHex, 'hex'), fixture.privateKey).toString('hex'),
      };
    });

    await expect(
      signAndVerifyCantonEd25519Payload({
        signer: fixture.signer,
        purpose: CantonEd25519SigningPurpose.EXTERNAL_PARTY_TOPOLOGY,
        operationId: fixture.partyId,
        partyId: fixture.partyId,
        synchronizerId: SYNCHRONIZER_ID,
        payloadHex: MULTI_HASH_HEX,
        signal: controller.signal,
      })
    ).resolves.toMatchObject({ signatureBase64: expect.any(String) as string });
  });

  it('aborts an unresolved signer after its call begins', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const controller = new AbortController();
    let signerSignal: AbortSignal | undefined;
    let markSignerStarted: (() => void) | undefined;
    const signerStarted = new Promise<void>((resolve) => {
      markSignerStarted = resolve;
    });
    fixture.signCantonPayload.mockImplementation(
      async (_request, options) =>
        new Promise<CantonEd25519Signature>(() => {
          signerSignal = options?.signal;
          markSignerStarted?.();
        })
    );

    const signed = signAndVerifyCantonEd25519Payload({
      signer: fixture.signer,
      purpose: CantonEd25519SigningPurpose.EXTERNAL_PARTY_TOPOLOGY,
      operationId: fixture.partyId,
      partyId: fixture.partyId,
      synchronizerId: SYNCHRONIZER_ID,
      payloadHex: MULTI_HASH_HEX,
      signal: controller.signal,
    });
    await signerStarted;
    controller.abort();

    await expect(signed).rejects.toThrow('signing request was aborted');
    expect(signerSignal?.aborted).toBe(true);
  });

  it('copies signing context keys without allowing __proto__ to change the result prototype', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const context = JSON.parse('{"__proto__":null,"provider":"test-provider"}') as Record<string, null | string>;

    const signed = await signAndVerifyCantonEd25519Payload({
      signer: fixture.signer,
      purpose: CantonEd25519SigningPurpose.EXTERNAL_PARTY_TOPOLOGY,
      operationId: fixture.partyId,
      partyId: fixture.partyId,
      synchronizerId: SYNCHRONIZER_ID,
      payloadHex: MULTI_HASH_HEX,
      context,
    });

    const normalizedContext = signed.request.context;
    expect(normalizedContext).toBeDefined();
    expect(Object.getPrototypeOf(normalizedContext)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(normalizedContext ?? {}, '__proto__')).toMatchObject({ value: null });
  });

  it('returns a bounded unknown reconciliation after an ambiguous allocation abort', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);
    const controller = new AbortController();
    ledgerClient.allocateExternalParty.mockImplementationOnce(async () => {
      controller.abort();
      throw new NetworkError('connection reset after upload');
    });

    try {
      await createExternalPartyWithEd25519Signer({
        ledgerClient,
        synchronizerId: SYNCHRONIZER_ID,
        partyHint: 'external-test',
        signer: fixture.signer,
        signal: controller.signal,
      });
      throw new Error('Expected external-party onboarding to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(ExternalPartyOnboardingError);
      expect(error).toMatchObject({
        reconciliation: {
          failure: { kind: 'ambiguous', shouldReconcile: true },
          status: {
            state: 'unknown',
            exists: null,
            ready: false,
            failedAt: 'party-details',
            failure: { message: 'Canton external-party reconciliation was aborted' },
          },
        },
        signingRequest: { partyId: fixture.partyId },
        signatureBase64: expect.any(String) as string,
      });
    }
    expect(ledgerClient.allocateExternalParty).toHaveBeenCalledWith(
      expect.objectContaining({ synchronizer: SYNCHRONIZER_ID }),
      { signal: controller.signal }
    );
    expect(ledgerClient.getPartyDetails).not.toHaveBeenCalled();
  });

  it('surfaces a pre-dispatch allocation cancellation without reconciliation', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);
    const controller = new AbortController();
    const abortError = new Error('allocation canceled before dispatch');
    abortError.name = 'AbortError';
    ledgerClient.allocateExternalParty.mockImplementationOnce(async () => {
      controller.abort();
      throw abortError;
    });

    await expect(
      createExternalPartyWithEd25519Signer({
        ledgerClient,
        synchronizerId: SYNCHRONIZER_ID,
        partyHint: 'external-test',
        signer: fixture.signer,
        signal: controller.signal,
      })
    ).rejects.toBe(abortError);
    expect(ledgerClient.getPartyDetails).not.toHaveBeenCalled();
  });

  it('aborts a pending reconciliation read after an ambiguous allocation failure', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);
    const controller = new AbortController();
    let markReconciliationStarted: (() => void) | undefined;
    const reconciliationStarted = new Promise<void>((resolve) => {
      markReconciliationStarted = resolve;
    });
    ledgerClient.allocateExternalParty.mockRejectedValueOnce(new NetworkError('connection reset after upload'));
    ledgerClient.getPartyDetails.mockImplementationOnce(
      async () =>
        new Promise<never>(() => {
          markReconciliationStarted?.();
        })
    );

    const onboarding = createExternalPartyWithEd25519Signer({
      ledgerClient,
      synchronizerId: SYNCHRONIZER_ID,
      partyHint: 'external-test',
      signer: fixture.signer,
      signal: controller.signal,
    });

    await reconciliationStarted;
    controller.abort();

    await expect(onboarding).rejects.toMatchObject({
      name: 'ExternalPartyOnboardingError',
      reconciliation: {
        failure: { kind: 'ambiguous', shouldReconcile: true },
        status: {
          state: 'unknown',
          exists: null,
          ready: false,
          failedAt: 'party-details',
          failure: { message: 'Canton external-party reconciliation was aborted' },
        },
      },
      signingRequest: { partyId: fixture.partyId },
    });
  });

  it('preserves an allocation conflict, unconfirmed, when its existence confirmation is aborted', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);
    const controller = new AbortController();
    let markConfirmationStarted: (() => void) | undefined;
    const confirmationStarted = new Promise<void>((resolve) => {
      markConfirmationStarted = resolve;
    });
    ledgerClient.allocateExternalParty.mockRejectedValueOnce(
      new ApiError('already exists', 409, 'Conflict', { code: 'ALREADY_EXISTS' })
    );
    ledgerClient.getPartyDetails.mockImplementationOnce(
      async () =>
        new Promise<never>(() => {
          markConfirmationStarted?.();
        })
    );

    const onboarding = createExternalPartyWithEd25519Signer({
      ledgerClient,
      synchronizerId: SYNCHRONIZER_ID,
      partyHint: 'external-test',
      signer: fixture.signer,
      signal: controller.signal,
    });

    await confirmationStarted;
    controller.abort();

    await expect(onboarding).rejects.toMatchObject({
      name: 'ExternalPartyOnboardingError',
      reconciliation: {
        failure: { kind: 'ambiguous', definite: false, shouldReconcile: true, status: 409 },
        status: { state: 'unknown', exists: null, ready: false, failedAt: 'party-details' },
      },
      signingRequest: { partyId: fixture.partyId },
    });
  });

  it('retains known party existence when allocation reconciliation aborts during readiness', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);
    const controller = new AbortController();
    let markReadinessStarted: (() => void) | undefined;
    const readinessStarted = new Promise<void>((resolve) => {
      markReadinessStarted = resolve;
    });
    ledgerClient.allocateExternalParty.mockRejectedValueOnce(new NetworkError('connection reset after upload'));
    ledgerClient.getConnectedSynchronizers.mockImplementationOnce(
      async () =>
        new Promise<never>(() => {
          markReadinessStarted?.();
        })
    );

    const onboarding = createExternalPartyWithEd25519Signer({
      ledgerClient,
      synchronizerId: SYNCHRONIZER_ID,
      partyHint: 'external-test',
      signer: fixture.signer,
      signal: controller.signal,
    });

    await readinessStarted;
    controller.abort();

    await expect(onboarding).rejects.toMatchObject({
      name: 'ExternalPartyOnboardingError',
      reconciliation: {
        failure: { kind: 'ambiguous', shouldReconcile: true },
        status: {
          state: 'unknown',
          exists: true,
          ready: false,
          failedAt: 'readiness',
          failure: { message: 'Canton external-party reconciliation was aborted' },
        },
      },
      signingRequest: { partyId: fixture.partyId },
    });
  });

  it('reports a 409 ALREADY_EXISTS as already-exists when reconciliation found the party and then aborted during readiness', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);
    const controller = new AbortController();
    let markReadinessStarted: (() => void) | undefined;
    const readinessStarted = new Promise<void>((resolve) => {
      markReadinessStarted = resolve;
    });
    ledgerClient.allocateExternalParty.mockRejectedValueOnce(
      new ApiError('already exists', 409, 'Conflict', { code: 'ALREADY_EXISTS' })
    );
    // The conflict's own lookup fails, so the 409 reaches reconciliation, whose lookup finds the party.
    ledgerClient.getPartyDetails.mockRejectedValueOnce(new NetworkError('connection reset during lookup'));
    ledgerClient.getConnectedSynchronizers.mockImplementationOnce(
      async () =>
        new Promise<never>(() => {
          markReadinessStarted?.();
        })
    );

    const onboarding = createExternalPartyWithEd25519Signer({
      ledgerClient,
      synchronizerId: SYNCHRONIZER_ID,
      partyHint: 'external-test',
      signer: fixture.signer,
      signal: controller.signal,
    });

    await readinessStarted;
    controller.abort();

    await expect(onboarding).rejects.toMatchObject({
      name: 'ExternalPartyOnboardingError',
      reconciliation: {
        failure: { kind: 'already-exists', definite: true, status: 409, code: 'ALREADY_EXISTS' },
        status: { state: 'unknown', exists: true, ready: false, failedAt: 'readiness' },
      },
      signingRequest: { partyId: fixture.partyId },
    });
    expect(ledgerClient.getPartyDetails).toHaveBeenCalledTimes(2);
  });

  it('aborts readiness after allocation without returning a successful onboarding result', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);
    const controller = new AbortController();
    ledgerClient.allocateExternalParty.mockImplementationOnce(async () => {
      controller.abort();
      return { partyId: fixture.partyId };
    });

    try {
      await createExternalPartyWithEd25519Signer({
        ledgerClient,
        synchronizerId: SYNCHRONIZER_ID,
        partyHint: 'external-test',
        signer: fixture.signer,
        readinessDelaysMs: [0],
        signal: controller.signal,
      });
      throw new Error('Expected external-party readiness to abort');
    } catch (error) {
      expect(error).toBeInstanceOf(ExternalPartyPostAllocationError);
      expect(error).toMatchObject({
        created: { partyId: fixture.partyId, synchronizerId: SYNCHRONIZER_ID },
        signingRequest: { partyId: fixture.partyId },
        signatureBase64: expect.any(String) as string,
        cause: { message: 'Canton party readiness wait was aborted' },
      });
    }
    expect(ledgerClient.getConnectedSynchronizers).not.toHaveBeenCalled();
  });

  it('preserves allocated-party recovery data when final reconciliation is aborted', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);
    const controller = new AbortController();
    let markReconciliationStarted: (() => void) | undefined;
    const reconciliationStarted = new Promise<void>((resolve) => {
      markReconciliationStarted = resolve;
    });
    ledgerClient.getPartyDetails.mockImplementationOnce(async () => {
      markReconciliationStarted?.();
      return new Promise<never>(() => undefined);
    });
    const onboarding = createExternalPartyWithEd25519Signer({
      ledgerClient,
      synchronizerId: SYNCHRONIZER_ID,
      partyHint: 'external-test',
      signer: fixture.signer,
      readinessDelaysMs: [0],
      signal: controller.signal,
    });

    await reconciliationStarted;
    controller.abort();

    try {
      await onboarding;
      throw new Error('Expected external-party reconciliation to abort');
    } catch (error) {
      expect(error).toBeInstanceOf(ExternalPartyPostAllocationError);
      expect(error).toMatchObject({
        created: { partyId: fixture.partyId, synchronizerId: SYNCHRONIZER_ID },
        signingRequest: { partyId: fixture.partyId },
        signatureBase64: expect.any(String) as string,
        cause: { message: 'Canton external-party reconciliation was aborted' },
      });
      expect(error).not.toHaveProperty('status');
    }
  });

  it('rejects when submit readiness does not settle within the requested wait window', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);
    ledgerClient.getConnectedSynchronizers.mockResolvedValue({
      connectedSynchronizers: [
        {
          synchronizerAlias: 'global-domain',
          synchronizerId: SYNCHRONIZER_ID,
          permission: 'PARTICIPANT_PERMISSION_OBSERVATION',
        },
      ],
    });

    try {
      await createExternalPartyWithEd25519Signer({
        ledgerClient,
        synchronizerId: SYNCHRONIZER_ID,
        partyHint: 'external-test',
        signer: fixture.signer,
        readinessDelaysMs: [0],
      });
      throw new Error('Expected external-party readiness to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(ExternalPartyPostAllocationError);
      expect(error).toMatchObject({
        created: { partyId: fixture.partyId, synchronizerId: SYNCHRONIZER_ID },
        signingRequest: { partyId: fixture.partyId },
        signatureBase64: expect.any(String) as string,
        status: { state: 'in-flight', exists: true, ready: false },
        cause: {
          code: OperationErrorCode.MISSING_DOMAIN_ID,
          context: {
            party: fixture.partyId,
            synchronizerId: SYNCHRONIZER_ID,
            readyWithinWaitWindow: false,
            status: { state: 'in-flight', exists: true, ready: false },
          },
        },
      });
    }
  });

  it('accepts readiness observed by final reconciliation after the poll window', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);
    ledgerClient.getConnectedSynchronizers
      .mockResolvedValueOnce({
        connectedSynchronizers: [
          {
            synchronizerAlias: 'global-domain',
            synchronizerId: SYNCHRONIZER_ID,
            permission: 'PARTICIPANT_PERMISSION_OBSERVATION',
          },
        ],
      })
      .mockResolvedValueOnce({
        connectedSynchronizers: [
          {
            synchronizerAlias: 'global-domain',
            synchronizerId: SYNCHRONIZER_ID,
            permission: 'PARTICIPANT_PERMISSION_SUBMISSION',
          },
        ],
      });

    await expect(
      createExternalPartyWithEd25519Signer({
        ledgerClient,
        synchronizerId: SYNCHRONIZER_ID,
        partyHint: 'external-test',
        signer: fixture.signer,
        readinessDelaysMs: [0],
      })
    ).resolves.toMatchObject({
      partyId: fixture.partyId,
      status: { state: 'ready', exists: true, ready: true },
    });
  });

  it('treats observation-only onboarding as allocated without polling for submit readiness', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);
    // The local participant only observes, so another participant must confirm (Canton needs one confirmer).
    const confirming = testParticipantUid('participant2', 0x02);
    ledgerClient.generateExternalPartyTopology.mockResolvedValue(
      generatedTopologyAnswer({
        partyId: fixture.partyId,
        publicKeyDerBase64: fixture.publicKeyDerBase64,
        participants: [
          { participantUid: LOCAL_PARTICIPANT_UID, permission: PERMISSION.OBSERVATION },
          { participantUid: confirming },
        ],
      })
    );
    ledgerClient.getConnectedSynchronizers.mockResolvedValue({
      connectedSynchronizers: [
        {
          synchronizerAlias: 'global-domain',
          synchronizerId: SYNCHRONIZER_ID,
          permission: 'PARTICIPANT_PERMISSION_OBSERVATION',
        },
      ],
    });

    await expect(
      createExternalPartyWithEd25519Signer({
        ledgerClient,
        synchronizerId: SYNCHRONIZER_ID,
        partyHint: 'external-test',
        signer: fixture.signer,
        localParticipantObservationOnly: true,
        otherConfirmingParticipantUids: [confirming],
        waitForReady: true,
        readinessDelaysMs: [0],
      })
    ).resolves.toMatchObject({
      partyId: fixture.partyId,
      status: { state: 'allocated', exists: true, ready: false },
    });
    expect(ledgerClient.getConnectedSynchronizers).toHaveBeenCalledTimes(1);
  });

  it('prepares, signs the recomputed hash, verifies, executes, and waits for an interactive submission', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);
    const answer = await honestPrepareAnswer({
      actAs: [fixture.partyId],
      commandId: 'command-123',
      synchronizerId: SYNCHRONIZER_ID,
    });
    ledgerClient.interactiveSubmissionPrepare.mockResolvedValueOnce(answer);

    const result = await executeExternalTransactionWithEd25519Signer({
      ledgerClient,
      commands: ARCHIVE_COMMANDS,
      commandId: 'command-123',
      submissionId: 'submission-123',
      userId: 'user-123',
      partyId: fixture.partyId,
      synchronizerId: SYNCHRONIZER_ID,
      signer: fixture.signer,
    });

    const preparedTransactionHashHex = Buffer.from(answer.preparedTransactionHash, 'base64').toString('hex');
    expect(ledgerClient.interactiveSubmissionPrepare).toHaveBeenCalledWith(
      expect.objectContaining({
        commandId: 'command-123',
        actAs: [fixture.partyId],
        synchronizerId: SYNCHRONIZER_ID,
        hashingSchemeVersion: 'HASHING_SCHEME_VERSION_V2',
      })
    );
    expect(fixture.signCantonPayload).toHaveBeenCalledWith(
      expect.objectContaining({
        purpose: CantonEd25519SigningPurpose.INTERACTIVE_SUBMISSION,
        operationId: 'command-123',
        partyId: fixture.partyId,
        payloadHex: preparedTransactionHashHex,
      }),
      { signal: expect.any(AbortSignal) as AbortSignal }
    );
    expect(ledgerClient.interactiveSubmissionExecuteAndWait).toHaveBeenCalledWith(
      expect.objectContaining({
        submissionId: 'submission-123',
        preparedTransaction: answer.preparedTransaction,
        hashingSchemeVersion: 'HASHING_SCHEME_VERSION_V2',
        partySignatures: {
          signatures: [
            {
              party: fixture.partyId,
              signatures: [
                expect.objectContaining({
                  signature: expect.any(String) as string,
                  signedBy: fixture.publicKeyFingerprint,
                }),
              ],
            },
          ],
        },
      })
    );
    expect(result).toMatchObject({
      commandId: 'command-123',
      submissionId: 'submission-123',
      preparedTransactionHashHex,
      submitted: { updateId: 'update-123' },
    });
  });

  it('rejects an interactive submission whose party is not controlled by the signer before preparing', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const other = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);

    await expect(
      executeExternalTransactionWithEd25519Signer({
        ledgerClient,
        commands: ARCHIVE_COMMANDS,
        commandId: 'command-mismatch',
        submissionId: 'submission-mismatch',
        userId: 'user-123',
        partyId: other.partyId,
        synchronizerId: SYNCHRONIZER_ID,
        signer: fixture.signer,
      })
    ).rejects.toThrow('Canton party ID does not match the submitted public key');
    expect(ledgerClient.interactiveSubmissionPrepare.mock.calls).toHaveLength(0);
  });

  it('prepares, signs and executes under the requested hashing scheme V3', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);

    const result = await executeExternalTransactionWithEd25519Signer({
      ledgerClient,
      commands: ARCHIVE_COMMANDS,
      commandId: 'command-v3',
      submissionId: 'submission-v3',
      userId: 'user-123',
      partyId: fixture.partyId,
      synchronizerId: SYNCHRONIZER_ID,
      hashingSchemeVersion: 'HASHING_SCHEME_VERSION_V3',
      signer: fixture.signer,
    });

    expect(ledgerClient.interactiveSubmissionPrepare).toHaveBeenCalledWith(
      expect.objectContaining({ hashingSchemeVersion: 'HASHING_SCHEME_VERSION_V3' })
    );
    expect(ledgerClient.interactiveSubmissionExecuteAndWait).toHaveBeenCalledWith(
      expect.objectContaining({ hashingSchemeVersion: 'HASHING_SCHEME_VERSION_V3' })
    );
    expect(fixture.signCantonPayload).toHaveBeenCalledWith(
      expect.objectContaining({ payloadHex: result.preparedTransactionHashHex }),
      expect.anything()
    );
  });

  describe.each(['HASHING_SCHEME_VERSION_V2', 'HASHING_SCHEME_VERSION_V3', 'HASHING_SCHEME_VERSION_V4'] as const)(
    'a participant answer the SDK did not ask for, under %s',
    (hashingSchemeVersion) => {
      it.each(DISHONEST_PREPARE_ANSWERS)(
        'is refused before the signer is called: $name',
        async (dishonest): Promise<void> => {
          const fixture = createSigningFixture();
          const ledgerClient = createMockLedgerClient(fixture);
          ledgerClient.interactiveSubmissionPrepare.mockImplementationOnce(
            async (request: PrepareRequestLike): Promise<PrepareAnswer> => dishonest.answer(request)
          );

          await expect(
            executeExternalTransactionWithEd25519Signer({
              ledgerClient,
              commands: ARCHIVE_COMMANDS,
              commandId: 'command-dishonest',
              submissionId: 'submission-dishonest',
              userId: 'user-123',
              partyId: fixture.partyId,
              synchronizerId: SYNCHRONIZER_ID,
              hashingSchemeVersion,
              signer: fixture.signer,
            })
          ).rejects.toMatchObject({
            code: OperationErrorCode.TRANSACTION_FAILED,
            ...(dishonest.code !== undefined ? { context: { code: dishonest.code, field: dishonest.field } } : {}),
          });
          expect(fixture.signCantonPayload).not.toHaveBeenCalled();
          expect(ledgerClient.interactiveSubmissionExecuteAndWait).not.toHaveBeenCalled();
        }
      );
    }
  );

  it('preserves caller-stable IDs and signing evidence on an ambiguous submission outcome', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);
    ledgerClient.interactiveSubmissionExecuteAndWait.mockRejectedValueOnce(
      new NetworkError('connection reset after submit')
    );

    try {
      await executeExternalTransactionWithEd25519Signer({
        ledgerClient,
        commands: ARCHIVE_COMMANDS,
        commandId: 'stable-command',
        submissionId: 'stable-submission',
        userId: 'user-123',
        partyId: fixture.partyId,
        synchronizerId: SYNCHRONIZER_ID,
        signer: fixture.signer,
      });
      throw new Error('Expected interactive submission to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(ExternalTransactionSubmissionError);
      expect(error).toMatchObject({
        kind: 'ambiguous',
        definite: false,
        commandId: 'stable-command',
        submissionId: 'stable-submission',
        partyId: fixture.partyId,
        preparedTransaction: expect.any(String) as string,
        hashingSchemeVersion: 'HASHING_SCHEME_VERSION_V2',
        prepared: {
          commandId: 'stable-command',
          preparedTransaction: expect.any(String) as string,
        },
        resubmission: {
          userId: 'user-123',
          preparedTransaction: expect.any(String) as string,
          submissionId: 'stable-submission',
          hashingSchemeVersion: 'HASHING_SCHEME_VERSION_V2',
          deduplicationPeriod: {
            DeduplicationDuration: { value: { seconds: 600, nanos: 0 } },
          },
          partySignatures: expect.any(Array) as unknown[],
        },
        signingRequest: { operationId: 'stable-command' },
        signatureBase64: expect.any(String) as string,
      });
    }
  });

  it('honors structured Canton submission certainty over HTTP status heuristics', async (): Promise<void> => {
    const fixture = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);
    ledgerClient.interactiveSubmissionExecuteAndWait
      .mockRejectedValueOnce(new ApiError('committed rejection', 503, 'Unavailable', { definiteAnswer: true }))
      .mockRejectedValueOnce(new ApiError('uncertain rejection', 400, 'Bad Request', { definiteAnswer: false }));

    const execute = async (suffix: string): Promise<void> => {
      await executeExternalTransactionWithEd25519Signer({
        ledgerClient,
        commands: ARCHIVE_COMMANDS,
        commandId: `certainty-${suffix}`,
        submissionId: `certainty-${suffix}`,
        userId: 'user-123',
        partyId: fixture.partyId,
        synchronizerId: SYNCHRONIZER_ID,
        signer: fixture.signer,
      });
    };

    await expect(execute('definite')).rejects.toMatchObject({
      kind: 'definite-rejection',
      definite: true,
      status: 503,
    });
    await expect(execute('ambiguous')).rejects.toMatchObject({
      kind: 'ambiguous',
      definite: false,
      status: 400,
    });
  });

  it.each([
    ['DUPLICATE_COMMAND', {}],
    ['DUPLICATE_COMMAND', { definiteAnswer: true }],
    ['SUBMISSION_ALREADY_IN_FLIGHT', {}],
  ])('reports a submission the participant already has (%s %j) as ambiguous', async (code, fields): Promise<void> => {
    const fixture = createSigningFixture();
    const ledgerClient = createMockLedgerClient(fixture);
    ledgerClient.interactiveSubmissionExecuteAndWait.mockRejectedValueOnce(
      new ApiError(`HTTP 409: ${code}`, 409, 'Conflict', { code, ...fields })
    );

    await expect(
      executeExternalTransactionWithEd25519Signer({
        ledgerClient,
        commands: ARCHIVE_COMMANDS,
        commandId: 'resent-command',
        submissionId: 'second-submission',
        userId: 'user-123',
        partyId: fixture.partyId,
        synchronizerId: SYNCHRONIZER_ID,
        signer: fixture.signer,
      })
    ).rejects.toMatchObject({ kind: 'ambiguous', definite: false, status: 409, code });
  });
});
