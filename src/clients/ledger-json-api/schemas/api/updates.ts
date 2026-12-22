import { z } from 'zod';
import { TraceContextSchema } from '../common';
import { ledgerNullableOptionalResponseField, ledgerOptionalPaidTrafficCostSchema } from '../wire';
import { JsCommandsSchema } from './commands';
import { OffsetCheckpointSchema } from './completions';
import { ArchivedEventDetailsSchema, CreatedEventDetailsSchema, ExercisedEventDetailsSchema } from './event-details';
import { EventFormatSchema } from './events';
import { JsReassignmentSchema } from './reassignment';

/**
 * Events inside a JsTransaction (AsyncAPI `Event`).
 *
 * - ACS_DELTA: CreatedEvent | ArchivedEvent
 * - LEDGER_EFFECTS: CreatedEvent | ExercisedEvent
 */
export const TransactionEventSchema = z.union([
  z.object({ CreatedEvent: CreatedEventDetailsSchema }),
  z.object({ ArchivedEvent: ArchivedEventDetailsSchema }),
  z.object({ ExercisedEvent: ExercisedEventDetailsSchema }),
]);

export const JsTransactionSchema = z.looseObject({
  updateId: z.string(),
  commandId: z.string().optional(),
  workflowId: z.string().optional(),
  /** ISO 8601. */
  effectiveAt: z.string(),
  offset: z.number(),
  events: z.array(TransactionEventSchema),
  synchronizerId: z.string(),
  /** Wire may send `null`; outputs normalize to `undefined`. */
  traceContext: ledgerNullableOptionalResponseField(TraceContextSchema),
  recordTime: z.string(),
  /** Set for externally signed submissions. Wire may send `null`; outputs normalize to `undefined`. */
  externalTransactionHash: ledgerNullableOptionalResponseField(z.string()),
  /**
   * Traffic cost paid by this participant for the confirmation request. Wire may send number, digit string, or `null`;
   * outputs normalize to digit string or `undefined`.
   */
  paidTrafficCost: ledgerOptionalPaidTrafficCostSchema,
});

/** REST/JS wrapper names (`JsTransaction`), unlike {@link WsUpdateSchema}. */
export const JsUpdateSchema = z.union([
  z.object({ JsTransaction: JsTransactionSchema }),
  z.object({ OffsetCheckpoint: OffsetCheckpointSchema }),
]);

/** Topology authorization event payloads (AsyncAPI `TopologyEventEvent`). */
const TopologyAuthorizationValueSchema = z.object({
  partyId: z.string(),
  participantId: z.string(),
  participantPermission: z.string().optional(),
});

const TopologyEventEventSchema = z.union([
  z.object({ Empty: z.object({}) }),
  z.object({ ParticipantAuthorizationAdded: z.object({ value: TopologyAuthorizationValueSchema }) }),
  z.object({ ParticipantAuthorizationChanged: z.object({ value: TopologyAuthorizationValueSchema }) }),
  z.object({
    ParticipantAuthorizationOnboarding: z.object({ value: TopologyAuthorizationValueSchema }),
  }),
  z.object({
    ParticipantAuthorizationRevoked: z.object({
      value: z.object({
        partyId: z.string(),
        participantId: z.string(),
      }),
    }),
  }),
]);

/** Topology transaction event schema for WebSocket streams (AsyncAPI `TopologyEvent`). */
export const WsTopologyEventSchema = z.looseObject({
  event: TopologyEventEventSchema.optional(),
});

/** Topology transaction body (AsyncAPI `JsTopologyTransaction`). */
export const WsTopologyTransactionSchema = z.looseObject({
  updateId: z.string(),
  offset: z.number(),
  /** ISO 8601. */
  recordTime: z.string(),
  synchronizerId: z.string(),
  events: z.array(WsTopologyEventSchema),
  traceContext: ledgerNullableOptionalResponseField(TraceContextSchema),
});

/**
 * WebSocket `/v2/updates` wrappers (AsyncAPI `Update`): each kind is value-wrapped, e.g. `{ Transaction: { value:
 * JsTransaction } }`.
 *
 * An unknown frame must fail rather than be skipped: a reader that skips a Transaction silently loses ledger data.
 */
export const WsUpdateSchema = z.union([
  z.object({ OffsetCheckpoint: OffsetCheckpointSchema }),
  z.object({ Reassignment: z.object({ value: JsReassignmentSchema }) }),
  z.object({ TopologyTransaction: z.object({ value: WsTopologyTransactionSchema }) }),
  z.object({ Transaction: z.object({ value: JsTransactionSchema }) }),
]);

export const UpdateStreamRequestSchema = z.object({
  userId: z.string().optional(),
  parties: z.array(z.string()),
  beginExclusive: z.number().optional(),
  eventFormat: EventFormatSchema.optional(),
});

export const UpdateStreamResponseSchema = z.object({
  update: JsUpdateSchema,
});

export const JsSubmitAndWaitForTransactionRequestSchema = z.object({
  commands: JsCommandsSchema,
  eventFormat: EventFormatSchema.optional(),
});

export const JsSubmitAndWaitForTransactionResponseSchema = z.object({
  transaction: JsTransactionSchema,
});

export const SubmitAndWaitResponseSchema = z.object({
  update: JsUpdateSchema,
});

export const GetUpdatesResponseSchema = z.array(
  z.object({
    update: JsUpdateSchema,
  })
);

/**
 * Get update by id / offset response.
 *
 * The lookup wire shape is `{ update: Update }`, where a transaction is `{ Transaction: { value: JsTransaction } }`
 * (same wrappers as the updates WebSocket), not `{ JsTransaction }`. A missing update is `UPDATE_NOT_FOUND`, not an
 * empty body, so `update` stays required.
 */
export const GetUpdateResponseSchema = z.object({
  update: WsUpdateSchema,
});

export type TransactionEvent = z.infer<typeof TransactionEventSchema>;
export type JsTransaction = z.infer<typeof JsTransactionSchema>;
export type JsUpdate = z.infer<typeof JsUpdateSchema>;
export type WsTopologyEvent = z.infer<typeof WsTopologyEventSchema>;
export type WsTopologyTransaction = z.infer<typeof WsTopologyTransactionSchema>;
export type WsUpdate = z.infer<typeof WsUpdateSchema>;
export type UpdateStreamRequest = z.infer<typeof UpdateStreamRequestSchema>;
export type UpdateStreamResponse = z.infer<typeof UpdateStreamResponseSchema>;
export type JsSubmitAndWaitForTransactionRequest = z.infer<typeof JsSubmitAndWaitForTransactionRequestSchema>;
export type JsSubmitAndWaitForTransactionResponse = z.infer<typeof JsSubmitAndWaitForTransactionResponseSchema>;
export type SubmitAndWaitResponse = z.infer<typeof SubmitAndWaitResponseSchema>;
export type GetUpdatesResponse = z.infer<typeof GetUpdatesResponseSchema>;
export type GetUpdateResponse = z.infer<typeof GetUpdateResponseSchema>;
