import { runInNewContext } from 'node:vm';
import {
  ApiError,
  AuthenticationError,
  CantonError,
  ConfigurationError,
  NetworkError,
  OperationError,
  OperationErrorCode,
  TimeoutError,
  UnknownMutationOutcomeError,
  ValidationError,
  isDefiniteCantonMutationRejection,
  isDuplicateCantonSubmission,
  normalizeCantonError,
  readCantonDefiniteAnswer,
} from '../../../src/core/errors';
import { WalletSubmitError } from '../../../src/wallets/errors';

describe('CantonError hierarchy', () => {
  it.each([
    [new CantonError('failed', 'TEST_CODE'), CantonError, 'CantonError', 'TEST_CODE'],
    [new ConfigurationError('failed'), ConfigurationError, 'ConfigurationError', 'CONFIGURATION_ERROR'],
    [new AuthenticationError('failed'), AuthenticationError, 'AuthenticationError', 'AUTHENTICATION_ERROR'],
    [new ApiError('failed', 500), ApiError, 'ApiError', 'API_ERROR'],
    [new ValidationError('failed'), ValidationError, 'ValidationError', 'VALIDATION_ERROR'],
    [new NetworkError('failed'), NetworkError, 'NetworkError', 'NETWORK_ERROR'],
    [
      new OperationError('failed', OperationErrorCode.MISSING_CONTRACT),
      OperationError,
      'OperationError',
      'MISSING_CONTRACT',
    ],
  ])('%s keeps its class, name and code', (error, errorClass, name, code) => {
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(CantonError);
    expect(error).toBeInstanceOf(errorClass);
    expect(error).toMatchObject({ message: 'failed', name, code });
  });

  it.each([
    [
      'CantonError',
      (context?: Record<string, unknown>): CantonError => new CantonError('failed', 'TEST_CODE', context),
    ],
    ['ValidationError', (context?: Record<string, unknown>): CantonError => new ValidationError('failed', context)],
    [
      'OperationError',
      (context?: Record<string, unknown>): CantonError =>
        new OperationError('failed', OperationErrorCode.MISSING_CONTRACT, context),
    ],
  ])('%s carries its context, undefined when omitted', (_name, create) => {
    expect(create({ field: 'amount', value: -1 }).context).toEqual({ field: 'amount', value: -1 });
    expect(create().context).toBeUndefined();
  });

  it('ApiError carries the status, status text and response, undefined when omitted', () => {
    const error = new ApiError('HTTP 400', 400, 'Bad Request', { code: 'BAD_REQUEST' });
    expect(error.status).toBe(400);
    expect(error.statusText).toBe('Bad Request');
    expect(error.response).toEqual({ code: 'BAD_REQUEST' });

    const bare = new ApiError('Request failed');
    expect(bare.status).toBeUndefined();
    expect(bare.statusText).toBeUndefined();
    expect(bare.response).toBeUndefined();
  });

  describe('TimeoutError', () => {
    it('creates error with NETWORK_ERROR code and TimeoutError name', () => {
      const error = new TimeoutError('Authentication request timed out after 250ms');
      expect(error.message).toBe('Authentication request timed out after 250ms');
      expect(error.code).toBe('NETWORK_ERROR');
      expect(error.name).toBe('TimeoutError');
    });

    it('inherits from NetworkError so existing instanceof NetworkError checks still match', () => {
      const error = new TimeoutError('Test');
      expect(error).toBeInstanceOf(NetworkError);
      expect(error).toBeInstanceOf(CantonError);
    });

    it('is distinguishable from a generic NetworkError via instanceof', () => {
      const timeoutError = new TimeoutError('timed out');
      const genericNetworkError = new NetworkError('connection reset');
      expect(timeoutError).toBeInstanceOf(TimeoutError);
      expect(genericNetworkError).not.toBeInstanceOf(TimeoutError);
    });
  });

  describe('UnknownMutationOutcomeError', () => {
    it('exposes only redacted mutation metadata', () => {
      const error = new UnknownMutationOutcomeError(
        {
          method: 'POST',
          endpoint: 'https://ledger.example/v2/commands',
          attempts: 2,
          attemptIdentifiers: ['command-1', 'command-2'],
        },
        new NetworkError('connection reset')
      );

      expect(error.code).toBe('UNKNOWN_MUTATION_OUTCOME');
      expect(error.context).toEqual({
        method: 'POST',
        endpoint: 'https://ledger.example/v2/commands',
        attempts: 2,
        attemptIdentifiers: ['command-1', 'command-2'],
      });
      expect(error.cause).toBeInstanceOf(NetworkError);
    });
  });

  it('sibling error classes are not instances of each other', () => {
    const errors = [
      new ConfigurationError('config'),
      new AuthenticationError('auth'),
      new ApiError('api', 500),
      new ValidationError('validation'),
      new NetworkError('network'),
      new OperationError('operation', OperationErrorCode.MISSING_CONTRACT),
    ];

    expect(errors.filter((e) => e instanceof ConfigurationError)).toHaveLength(1);
    expect(errors.filter((e) => e instanceof AuthenticationError)).toHaveLength(1);
    expect(errors.filter((e) => e instanceof ApiError)).toHaveLength(1);
    expect(errors.filter((e) => e instanceof ValidationError)).toHaveLength(1);
    expect(errors.filter((e) => e instanceof NetworkError)).toHaveLength(1);
    expect(errors.filter((e) => e instanceof OperationError)).toHaveLength(1);
  });
});

describe('normalizeCantonError', () => {
  it('normalizes ApiError details for consumers', () => {
    const error = new ApiError('HTTP 409: ALREADY_EXISTS', 409, 'Conflict', {
      code: 'ALREADY_EXISTS',
      message: 'Party already exists',
    });

    expect(normalizeCantonError(error)).toEqual({
      name: 'ApiError',
      message: 'HTTP 409: ALREADY_EXISTS',
      status: 409,
      statusText: 'Conflict',
      code: 'ALREADY_EXISTS',
      context: {
        code: 'ALREADY_EXISTS',
        message: 'Party already exists',
      },
      response: {
        code: 'ALREADY_EXISTS',
        message: 'Party already exists',
      },
    });
  });

  it('normalizes operation errors without HTTP status', () => {
    const error = new OperationError('Canton transfer failed', OperationErrorCode.TRANSACTION_FAILED, {
      senderPartyId: 'sender::fingerprint',
    });

    expect(normalizeCantonError(error)).toEqual({
      name: 'OperationError',
      message: 'Canton transfer failed',
      code: OperationErrorCode.TRANSACTION_FAILED,
      context: {
        senderPartyId: 'sender::fingerprint',
      },
      response: {
        senderPartyId: 'sender::fingerprint',
      },
    });
  });

  it('normalizes SDK-shaped legacy errors with statusCode and response', () => {
    const error = Object.assign(new Error('HTTP 429'), {
      name: 'ApiError',
      statusCode: 429,
      statusText: 'Too Many Requests',
      response: { code: 'RESOURCE_EXHAUSTED' },
    });

    expect(normalizeCantonError(error)).toEqual({
      name: 'ApiError',
      message: 'HTTP 429',
      status: 429,
      statusText: 'Too Many Requests',
      code: 'RESOURCE_EXHAUSTED',
      context: { code: 'RESOURCE_EXHAUSTED' },
      response: { code: 'RESOURCE_EXHAUSTED' },
    });
  });

  it('falls back to legacy response when context is undefined', () => {
    const error = Object.assign(new Error('HTTP 400'), {
      name: 'ApiError',
      status: 400,
      context: undefined,
      response: { code: 'UNKNOWN_CONTRACT_SYNCHRONIZERS' },
    });

    expect(normalizeCantonError(error)).toEqual({
      name: 'ApiError',
      message: 'HTTP 400',
      status: 400,
      code: 'UNKNOWN_CONTRACT_SYNCHRONIZERS',
      context: { code: 'UNKNOWN_CONTRACT_SYNCHRONIZERS' },
      response: { code: 'UNKNOWN_CONTRACT_SYNCHRONIZERS' },
    });
    expect(isDefiniteCantonMutationRejection(error)).toBe(true);
  });

  it('ignores plain errors without SDK markers', () => {
    expect(normalizeCantonError(new Error('plain failure'))).toBeNull();
  });
});

describe('isDefiniteCantonMutationRejection', () => {
  it('treats received 4xx responses as definite independently from retryability', () => {
    expect(isDefiniteCantonMutationRejection(new ApiError('bad request', 400))).toBe(true);
    expect(isDefiniteCantonMutationRejection(new ApiError('conflict', 409))).toBe(true);
    expect(isDefiniteCantonMutationRejection(new ApiError('not found', 404))).toBe(true);
    expect(
      isDefiniteCantonMutationRejection(
        new ApiError('invalid argument', 400, 'Bad Request', { code: 'INVALID_ARGUMENT' })
      )
    ).toBe(true);
    expect(
      isDefiniteCantonMutationRejection(new ApiError('conflict', 409, 'Conflict', { code: 'ALREADY_EXISTS' }))
    ).toBe(true);
    expect(
      isDefiniteCantonMutationRejection(
        new ApiError('unknown contract synchronizers', 400, 'Bad Request', { code: 'UNKNOWN_CONTRACT_SYNCHRONIZERS' })
      )
    ).toBe(true);
    expect(
      isDefiniteCantonMutationRejection(
        new ApiError('sequencer backpressure', 409, 'Conflict', { code: 'SEQUENCER_BACKPRESSURE' })
      )
    ).toBe(true);
  });

  it('does not treat ambiguous or non-HTTP errors as definite rejections', () => {
    expect(isDefiniteCantonMutationRejection(new ApiError('timeout', 408))).toBe(false);
    expect(isDefiniteCantonMutationRejection(new ApiError('too early', 425))).toBe(false);
    expect(isDefiniteCantonMutationRejection(new ApiError('rate limited', 429))).toBe(false);
    expect(isDefiniteCantonMutationRejection(new ApiError('server error', 503))).toBe(false);
    expect(isDefiniteCantonMutationRejection(new NetworkError('network unavailable'))).toBe(false);
    expect(isDefiniteCantonMutationRejection(new OperationError('failed', OperationErrorCode.TRANSACTION_FAILED))).toBe(
      false
    );
  });
});

describe('isDuplicateCantonSubmission', () => {
  it.each(['DUPLICATE_COMMAND', 'SUBMISSION_ALREADY_IN_FLIGHT'])(
    'recognizes %s, never a definite rejection',
    (code) => {
      const error = new ApiError('conflict', 409, 'Conflict', { code });
      expect(isDuplicateCantonSubmission(error)).toBe(true);
      expect(isDefiniteCantonMutationRejection(error)).toBe(false);
    }
  );

  // The two bodies Splice's validator sends (HttpErrorHandler.scala): its own message, or Canton's description.
  it.each([
    'CreateTokenStandardTransfer duplicate command',
    'DUPLICATE_COMMAND(10,0a1b2c3d): A command with the given command id has already been successfully processed',
  ])('recognizes the validator wallet API: %s', (text) => {
    const error = new ApiError('conflict', 409, 'Conflict', { error: text });
    expect(isDuplicateCantonSubmission(error)).toBe(true);
    expect(isDefiniteCantonMutationRejection(error)).toBe(false);
  });

  it("keeps the validator's other refusals definite", () => {
    for (const [status, text] of [
      [409, 'DAML_FAILURE(9,0a1b2c3d): not DUPLICATE_COMMAND(10,x)'],
      [409, 'DAML_FAILURE(9,0a1b2c3d): duplicate command'],
      [409, 'User already exists'],
      [400, 'CreateTokenStandardTransfer duplicate command'],
    ] as const) {
      const error = new ApiError('refused', status, undefined, { error: text });
      expect(isDuplicateCantonSubmission(error)).toBe(false);
      expect(isDefiniteCantonMutationRejection(error)).toBe(true);
    }
  });

  it("finds the refusal in a wallet's submit error and in causes, and survives a cycle", () => {
    const causedBy = (cause: unknown): Error => Object.assign(new Error('payment failed'), { cause });
    const refusal = new ApiError('conflict', 409, 'Conflict', { code: 'DUPLICATE_COMMAND' });
    const retried = new UnknownMutationOutcomeError(
      { method: 'POST', endpoint: 'https://ledger.example/v2/commands', attempts: 2 },
      refusal
    );
    expect(isDuplicateCantonSubmission(retried)).toBe(true);
    expect(isDuplicateCantonSubmission(causedBy(retried))).toBe(true);
    const wallet = new WalletSubmitError('unknown', 'refused', { cantonErrorId: 'SUBMISSION_ALREADY_IN_FLIGHT' });
    expect(isDuplicateCantonSubmission(wallet)).toBe(true);

    const otherRealm: unknown = runInNewContext(
      "Object.assign(new Error('refused'), { name: 'WalletSubmitError', cantonErrorId: 'DUPLICATE_COMMAND' })"
    );
    expect(otherRealm).not.toBeInstanceOf(Error);
    expect(isDuplicateCantonSubmission(otherRealm)).toBe(true);
    expect(isDuplicateCantonSubmission(causedBy(otherRealm))).toBe(true);

    for (const plain of [
      { code: 'DUPLICATE_COMMAND', definiteAnswer: true },
      { status: 409, context: { code: 'SUBMISSION_ALREADY_IN_FLIGHT' } },
      { statusCode: 409, response: { error: 'CreateTokenStandardTransfer duplicate command' } },
    ]) {
      expect(isDuplicateCantonSubmission(plain)).toBe(true);
      expect(isDuplicateCantonSubmission(causedBy(plain))).toBe(true);
    }
    expect(isDuplicateCantonSubmission({ code: 'ALREADY_EXISTS', status: 409 })).toBe(false);

    const cycle: { cause?: unknown } & Error = new Error('a');
    cycle.cause = causedBy(cycle);
    expect(isDuplicateCantonSubmission(cycle)).toBe(false);
  });

  it('ignores other conflicts and errors', () => {
    for (const code of ['ALREADY_EXISTS', 'DUPLICATE_CONTRACT_KEY', 'LOCAL_VERDICT_LOCKED_CONTRACTS']) {
      const error = new ApiError('conflict', 409, 'Conflict', { code });
      expect(isDuplicateCantonSubmission(error)).toBe(false);
      expect(isDefiniteCantonMutationRejection(error)).toBe(true);
    }
    expect(isDuplicateCantonSubmission(new ApiError('conflict', 409))).toBe(false);
    expect(isDuplicateCantonSubmission(new NetworkError('DUPLICATE_COMMAND'))).toBe(false);
    expect(isDuplicateCantonSubmission(undefined)).toBe(false);
  });
});

describe('readCantonDefiniteAnswer', () => {
  it('reads certainty from raw Canton errors and normalized API response bodies', () => {
    expect(readCantonDefiniteAnswer({ definiteAnswer: true })).toBe(true);
    expect(readCantonDefiniteAnswer({ definite_answer: false })).toBe(false);
    expect(
      readCantonDefiniteAnswer(new ApiError('uncertain rejection', 400, 'Bad Request', { definiteAnswer: false }))
    ).toBe(false);
  });

  it('ignores absent and non-boolean certainty fields', () => {
    expect(readCantonDefiniteAnswer({ definiteAnswer: 'true' })).toBeUndefined();
    expect(readCantonDefiniteAnswer(new ApiError('no certainty', 503))).toBeUndefined();
  });
});
