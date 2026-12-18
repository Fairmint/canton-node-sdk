import { ApiError, type ErrorContext } from '../../../../../core/errors';
import { isRecord } from '../../../../../core/utils/type-guards';
import { type JsCantonError, type WsCantonError } from '../../../schemas/api/errors';

const MAX_CONTEXT_KEYS = 4;
const CONTEXT_VALUE_LIMIT = 80;

function copyPresent(target: Record<string, unknown>, key: string, value: unknown): void {
  if (value !== undefined) target[key] = value;
}

/** Short `key=value` list of the scalar entries in Canton's error `context`, for the error message. */
function summarizeContext(context: WsCantonError['context']): string | undefined {
  if (!isRecord(context)) return undefined;
  const parts: string[] = [];
  for (const [key, value] of Object.entries(context)) {
    if (parts.length >= MAX_CONTEXT_KEYS) break;
    const shown = summarizeValue(value);
    if (shown !== undefined) parts.push(`${key}=${shown}`);
  }
  return parts.length > 0 ? parts.join(', ') : undefined;
}

function summarizeValue(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const collapsed = value.replace(/[\r\n\t]/g, ' ');
    return collapsed.length > CONTEXT_VALUE_LIMIT ? `${collapsed.slice(0, CONTEXT_VALUE_LIMIT)}...` : collapsed;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

function wsErrorContext(error: WsCantonError): ErrorContext {
  const context: Record<string, unknown> = {
    code: error.code,
    cause: error.cause,
    errorCategory: error.errorCategory,
  };
  copyPresent(context, 'correlationId', error.correlationId);
  copyPresent(context, 'traceId', error.traceId);
  copyPresent(context, 'context', error.context);
  copyPresent(context, 'resources', error.resources);
  copyPresent(context, 'grpcCodeValue', error.grpcCodeValue);
  copyPresent(context, 'retryInfo', error.retryInfo);
  copyPresent(context, 'definiteAnswer', error.definiteAnswer);
  return context;
}

function wsErrorMessage(error: WsCantonError): string {
  let message = `WebSocket error [${error.code}]: ${error.cause}`;
  if (typeof error.grpcCodeValue === 'number') {
    message += ` [grpcCodeValue=${error.grpcCodeValue}]`;
  }
  const summary = summarizeContext(error.context);
  if (summary !== undefined) message += ` [context: ${summary}]`;
  return message;
}

/**
 * An `ApiError` for a Canton WebSocket error frame. The message keeps `WebSocket error [<code>]: <cause>` and, when the
 * frame has one, the gRPC status. `context` is the frame (`code`, `cause`, `errorCategory`, `grpcCodeValue`, nested
 * `context`, ...), so a redacted "security-sensitive" cause can still be told apart as auth, permission or internal.
 */
export function cantonWebSocketApiError(errorResponse: JsCantonError | WsCantonError): ApiError {
  if ('cause' in errorResponse) {
    return new ApiError(wsErrorMessage(errorResponse), undefined, undefined, wsErrorContext(errorResponse));
  }
  const codeStr = JSON.stringify(errorResponse.code);
  return new ApiError(`WebSocket error [${codeStr}]: ${errorResponse.message}`, undefined, undefined, {
    code: errorResponse.code,
    message: errorResponse.message,
    ...(errorResponse.details !== undefined ? { details: errorResponse.details } : {}),
  });
}
