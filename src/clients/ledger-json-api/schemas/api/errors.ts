import { z } from 'zod';
import { RecordSchema } from '../base';

export const ErrorResponseSchema = z.object({
  error: z.string(),
  details: RecordSchema.optional(),
});

const HttpErrorDetailsSchema = z.object({
  name: z.string().optional(),
  message: z.string(),
  status: z.number().optional(),
  code: z.string().optional(),
  response: RecordSchema.optional(),
});

export const BadRequestErrorSchema = ErrorResponseSchema.extend({
  details: HttpErrorDetailsSchema.extend({ status: z.literal(400).optional() }).optional(),
});

export const UnauthorizedErrorSchema = ErrorResponseSchema.extend({
  details: HttpErrorDetailsSchema.extend({ status: z.literal(401).optional() }).optional(),
});

export const ForbiddenErrorSchema = ErrorResponseSchema.extend({
  details: HttpErrorDetailsSchema.extend({ status: z.literal(403).optional() }).optional(),
});

export const NotFoundErrorSchema = ErrorResponseSchema.extend({
  details: HttpErrorDetailsSchema.extend({ status: z.literal(404).optional() }).optional(),
});

export const ConflictErrorSchema = ErrorResponseSchema.extend({
  details: HttpErrorDetailsSchema.extend({ status: z.literal(409).optional() }).optional(),
});

export const UnprocessableEntityErrorSchema = ErrorResponseSchema.extend({
  details: HttpErrorDetailsSchema.extend({ status: z.literal(422).optional() }).optional(),
});

export const TooManyRequestsErrorSchema = ErrorResponseSchema.extend({
  details: HttpErrorDetailsSchema.extend({ status: z.literal(429).optional() }).optional(),
});

export const InternalServerErrorSchema = ErrorResponseSchema.extend({
  details: HttpErrorDetailsSchema.extend({ status: z.literal(500).optional() }).optional(),
});

export const ServiceUnavailableErrorSchema = ErrorResponseSchema.extend({
  details: HttpErrorDetailsSchema.extend({ status: z.literal(503).optional() }).optional(),
});

export const JsErrorCodeKindSchema = z.union([
  z.object({ JsAborted: z.object({}) }),
  z.object({ JsContractNotFound: z.object({}) }),
  z.object({ JsDisconnected: z.object({}) }),
  z.object({ JsDuplicateCommand: z.object({}) }),
  z.object({ JsInconsistent: z.object({}) }),
  z.object({ JsInvalidArgument: z.object({}) }),
  z.object({ JsInvalidLedgerTime: z.object({}) }),
  z.object({ JsOutOfQuota: z.object({}) }),
  z.object({ JsPartyNotKnownOnLedger: z.object({}) }),
  z.object({ JsResourceExhausted: z.object({}) }),
  z.object({ JsSubmitterCannotActViaParticipant: z.object({}) }),
  z.object({ JsTemplateNotFound: z.object({}) }),
  z.object({ JsTimedOut: z.object({}) }),
  z.object({ JsTransactionNotFound: z.object({}) }),
  z.object({ JsUnauthenticated: z.object({}) }),
  z.object({ JsUnknown: z.object({}) }),
  z.object({ JsUnsupported: z.object({}) }),
  z.object({ JsUserManagement: z.object({}) }),
  z.object({ JsValueNotFound: z.object({}) }),
]);

export const JsErrorCodeSchema = z.object({
  kind: JsErrorCodeKindSchema,
});

export const JsCantonErrorSchema = z.object({
  code: JsErrorCodeSchema,
  message: z.string(),
  /** Error details (optional) - structure varies by error code */
  details: RecordSchema.optional(),
});

export const JsErrorSchema = z.object({
  code: JsErrorCodeSchema,
  message: z.string(),
  /** Error details (optional) - structure varies by error code */
  details: RecordSchema.optional(),
});

export type HttpErrorDetails = z.infer<typeof HttpErrorDetailsSchema>;
export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;
export type BadRequestError = z.infer<typeof BadRequestErrorSchema>;
export type UnauthorizedError = z.infer<typeof UnauthorizedErrorSchema>;
export type ForbiddenError = z.infer<typeof ForbiddenErrorSchema>;
export type NotFoundError = z.infer<typeof NotFoundErrorSchema>;
export type ConflictError = z.infer<typeof ConflictErrorSchema>;
export type UnprocessableEntityError = z.infer<typeof UnprocessableEntityErrorSchema>;
export type TooManyRequestsError = z.infer<typeof TooManyRequestsErrorSchema>;
export type InternalServerError = z.infer<typeof InternalServerErrorSchema>;
export type ServiceUnavailableError = z.infer<typeof ServiceUnavailableErrorSchema>;
export type JsErrorCodeKind = z.infer<typeof JsErrorCodeKindSchema>;
export type JsErrorCode = z.infer<typeof JsErrorCodeSchema>;
export type JsCantonError = z.infer<typeof JsCantonErrorSchema>;
export type JsError = z.infer<typeof JsErrorSchema>;

/** Error frame of WebSocket endpoints (AsyncAPI). It differs from REST errors: it has `cause` and a string `code`. */
export const WsCantonErrorSchema = z.object({
  code: z.string(),
  cause: z.string(),
  correlationId: z.string().nullable().optional(),
  traceId: z.string().nullable().optional(),
  context: RecordSchema.nullable().optional(),
  resources: z
    .array(z.tuple([z.string(), z.string()]))
    .nullable()
    .optional(),
  errorCategory: z.number().int(),
  grpcCodeValue: z.number().int().nullable().optional(),
  retryInfo: z.string().nullable().optional(),
  definiteAnswer: z.boolean().nullable().optional(),
});

export type WsCantonError = z.infer<typeof WsCantonErrorSchema>;
