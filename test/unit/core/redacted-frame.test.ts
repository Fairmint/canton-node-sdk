import {
  GRPC_PERMISSION_DENIED,
  GRPC_UNAUTHENTICATED,
  isRecoverableRedactedFrame,
  redactedFrameMayRejectToken,
} from '../../../src/core/ws/redactedFrame';

const REDACTED = 'A security-sensitive error has been received';

function frame(grpcCodeValue: number | null | undefined): Record<string, unknown> {
  return {
    code: 'NA',
    cause: REDACTED,
    errorCategory: 8,
    ...(grpcCodeValue !== undefined ? { grpcCodeValue } : {}),
  };
}

describe('redacted WebSocket error frames', () => {
  it.each([
    ['UNAUTHENTICATED', frame(GRPC_UNAUTHENTICATED)],
    ['INTERNAL', frame(13)],
    ['a missing gRPC status', frame(undefined)],
    ['a null gRPC status', frame(null)],
  ])('can be retried when the status is %s', (_name, parsed) => {
    expect(isRecoverableRedactedFrame(parsed)).toBe(true);
  });

  it('is not retried when the status is PERMISSION_DENIED', () => {
    expect(isRecoverableRedactedFrame(frame(GRPC_PERMISSION_DENIED))).toBe(false);
  });

  it.each([
    ['a real permission cause', { code: 'PERMISSION_DENIED', cause: 'party not hosted', errorCategory: 7 }],
    ['a data frame', { contractEntry: {}, code: 'NA', cause: REDACTED, errorCategory: 8, grpcCodeValue: 16 }],
    ['an updates frame', { update: {}, code: 'NA', cause: REDACTED }],
    ['a non-object', 'A security-sensitive error has been received'],
    ['a frame without a code', { cause: REDACTED, errorCategory: 8 }],
  ])('is not a recoverable frame for %s', (_name, parsed) => {
    expect(isRecoverableRedactedFrame(parsed)).toBe(false);
  });

  it('drops the token for UNAUTHENTICATED and for an unknown status, and keeps it for INTERNAL', () => {
    expect(redactedFrameMayRejectToken(frame(GRPC_UNAUTHENTICATED))).toBe(true);
    expect(redactedFrameMayRejectToken(frame(undefined))).toBe(true);
    expect(redactedFrameMayRejectToken(frame(null))).toBe(true);
    expect(redactedFrameMayRejectToken(frame(13))).toBe(false);
    expect(redactedFrameMayRejectToken(frame(GRPC_PERMISSION_DENIED))).toBe(false);
  });
});
