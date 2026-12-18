import { cantonWebSocketApiError } from '../../../src/clients/ledger-json-api/operations/v2/utils/ws-api-error';
import { ApiError } from '../../../src/core/errors';

describe('cantonWebSocketApiError', () => {
  it('keeps the gRPC status, cause and nested context of a redacted frame', () => {
    const error = cantonWebSocketApiError({
      code: 'NA',
      cause: 'A security-sensitive error has been received',
      correlationId: null,
      traceId: 'trace-1',
      context: { ledger_api_error: 'invalid token' },
      resources: [],
      errorCategory: 8,
      grpcCodeValue: 16,
      retryInfo: null,
      definiteAnswer: false,
    });

    expect(error).toBeInstanceOf(ApiError);
    expect(error.message).toBe(
      'WebSocket error [NA]: A security-sensitive error has been received [grpcCodeValue=16] [context: ledger_api_error=invalid token]'
    );
    expect(error.context).toEqual({
      code: 'NA',
      cause: 'A security-sensitive error has been received',
      errorCategory: 8,
      correlationId: null,
      traceId: 'trace-1',
      context: { ledger_api_error: 'invalid token' },
      resources: [],
      grpcCodeValue: 16,
      retryInfo: null,
      definiteAnswer: false,
    });
  });

  it('leaves the message unchanged when the frame has no gRPC status or context summary', () => {
    const error = cantonWebSocketApiError({
      code: 'INTERNAL',
      cause: 'stream failed',
      errorCategory: 1,
    });

    expect(error.message).toBe('WebSocket error [INTERNAL]: stream failed');
    expect(error.context).toMatchObject({ code: 'INTERNAL', cause: 'stream failed', errorCategory: 1 });
  });

  it('keeps a JsCantonError code, message and details', () => {
    const error = cantonWebSocketApiError({
      code: { kind: { JsInvalidArgument: {} } },
      message: 'bad filter',
      details: { field: 'parties' },
    });

    expect(error.message).toBe('WebSocket error [{"kind":{"JsInvalidArgument":{}}}]: bad filter');
    expect(error.context).toEqual({
      code: { kind: { JsInvalidArgument: {} } },
      message: 'bad filter',
      details: { field: 'parties' },
    });
  });
});
