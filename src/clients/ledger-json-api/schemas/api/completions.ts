import { z } from 'zod';
import { TraceContextSchema } from '../common';
import { ledgerNullableOptionalResponseField, ledgerOptionalPaidTrafficCostSchema } from '../wire';
import { DeduplicationPeriodSchema } from './commands';
import { StatusDetailsSchema } from './event-details';

export const JsStatusSchema = z.object({
  code: z.number(),
  message: z.string(),
  details: z.array(StatusDetailsSchema).optional(),
});

export const SynchronizerTimeSchema = z.object({
  synchronizerId: z.string(),
  recordTime: z.string(),
});

export const CompletionSchema = z.object({
  value: z.object({
    commandId: z.string(),
    status: JsStatusSchema.optional(),
    updateId: z.string().optional(),
    userId: z.string().optional(),
    actAs: z.array(z.string()).optional(),
    submissionId: z.string().optional(),
    /** Deduplication period (optional; WS may use multiple shapes). */
    deduplicationPeriod: z
      .union([
        // Standard REST/JS shapes
        DeduplicationPeriodSchema,
        // WS variants with nested value wrappers or primitives
        z.object({ DeduplicationOffset: z.object({ value: z.object({ offset: z.number() }) }) }),
        z.object({ DeduplicationOffset: z.object({ value: z.number() }) }),
        z.object({ DeduplicationOffset: z.object({ offset: z.number() }) }),
        z.object({ DeduplicationOffset: z.number() }),
        z.object({ DeduplicationOffset: z.string() }),
        z.object({ DeduplicationDuration: z.object({ value: z.object({ seconds: z.number() }) }) }),
        z.object({ DeduplicationDuration: z.object({ value: z.number() }) }),
        z.object({ DeduplicationDuration: z.object({ seconds: z.number() }) }),
        z.object({ DeduplicationDuration: z.number() }),
        z.object({ DeduplicationDuration: z.string() }),
        // Sometimes an explicit Empty or empty object
        z.object({ Empty: z.object({}).strict() }),
        z.object({}).strict(),
      ])
      .optional()
      .nullable(),
    /** Wire may send `null`, or null W3C fields (`tracestate` / `traceparent`); outputs normalize to `undefined`. */
    traceContext: ledgerNullableOptionalResponseField(TraceContextSchema),
    /**
     * Traffic cost (in traffic units) paid by this participant for ordering the confirmation request. Absent or zero on
     * older nodes. Wire may send number, digit string, or `null`; outputs normalize to digit string or `undefined`.
     */
    paidTrafficCost: ledgerOptionalPaidTrafficCostSchema,
    /** Hash of the transaction (Ledger API 3.7), the one `completion-by-hash` takes; hex. */
    transactionHash: ledgerNullableOptionalResponseField(z.string()),

    /** Offset for resuming the stream. */
    offset: z.number(),
    synchronizerTime: SynchronizerTimeSchema,
  }),
});

export const OffsetCheckpointSchema = z.object({
  value: z.object({
    offset: z.number(),
    synchronizerTimes: z.array(SynchronizerTimeSchema),
  }),
});

export const CompletionResponseSchema = z.union([
  z.object({ Completion: CompletionSchema }),
  z.object({ Empty: z.object({}) }),
  z.object({ OffsetCheckpoint: OffsetCheckpointSchema }),
]);

export const CompletionStreamRequestSchema = z.object({
  userId: z.string().optional(),
  parties: z.array(z.string()),
  beginExclusive: z.number().optional(),
});

export const CompletionStreamResponseSchema = z.object({
  completionResponse: CompletionResponseSchema,
});

export type JsStatus = z.infer<typeof JsStatusSchema>;
export type DeduplicationPeriod = z.infer<typeof DeduplicationPeriodSchema>;
export type SynchronizerTime = z.infer<typeof SynchronizerTimeSchema>;
export type Completion = z.infer<typeof CompletionSchema>;
export type OffsetCheckpoint = z.infer<typeof OffsetCheckpointSchema>;
export type CompletionResponse = z.infer<typeof CompletionResponseSchema>;
export type CompletionStreamRequest = z.infer<typeof CompletionStreamRequestSchema>;
export type CompletionStreamResponse = z.infer<typeof CompletionStreamResponseSchema>;
