import { isRecord } from '../utils/type-guards';

/**
 * Cause Canton substitutes for the details of a security-sensitive error. Auth failures, permission denials and
 * internal errors share it; `grpcCodeValue` is what tells them apart.
 */
export const REDACTED_SECURITY_SENSITIVE_CAUSE = 'A security-sensitive error has been received';

/** GRPC status PERMISSION_DENIED. The token was accepted and the call is forbidden. */
export const GRPC_PERMISSION_DENIED = 7;

/** GRPC status UNAUTHENTICATED. The bearer token was rejected. */
export const GRPC_UNAUTHENTICATED = 16;

/** Top-level keys of a ledger data frame. An error frame does not carry them. */
const DATA_FRAME_KEYS = ['completionResponse', 'contractEntry', 'update'] as const;

function causeIsRedacted(parsed: Record<string, unknown>): boolean {
  const { cause } = parsed;
  return typeof cause === 'string' && cause.trim() === REDACTED_SECURITY_SENSITIVE_CAUSE;
}

function grpcCode(parsed: Record<string, unknown>): number | undefined {
  const { grpcCodeValue } = parsed;
  return typeof grpcCodeValue === 'number' && Number.isInteger(grpcCodeValue) ? grpcCodeValue : undefined;
}

/**
 * A ledger WebSocket error frame whose cause Canton redacted: UNAUTHENTICATED, INTERNAL, or one that omits
 * `grpcCodeValue`. PERMISSION_DENIED is excluded: the token was accepted, so a retry would not help.
 */
export function isRecoverableRedactedFrame(parsed: unknown): boolean {
  if (!isRecord(parsed) || !('code' in parsed) || !causeIsRedacted(parsed)) return false;
  if (DATA_FRAME_KEYS.some((key) => key in parsed)) return false;
  return grpcCode(parsed) !== GRPC_PERMISSION_DENIED;
}

/**
 * Whether to drop the token that authenticated this socket. True for UNAUTHENTICATED and for a redacted frame that does
 * not say which gRPC status it was.
 */
export function redactedFrameMayRejectToken(parsed: unknown): boolean {
  if (!isRecord(parsed) || !isRecoverableRedactedFrame(parsed)) return false;
  const code = grpcCode(parsed);
  return code === undefined || code === GRPC_UNAUTHENTICATED;
}
