import { z } from 'zod';
import { TraceContextSchema } from '../common';
import { ledgerNullableOptionalResponseField, ledgerOptionalPaidTrafficCostSchema } from '../wire';
import { AssignCommandSchema, UnassignCommandSchema } from './commands';
import { CreatedEventDetailsSchema, EmptyCommandSchema, UnassignedEventDetailsSchema } from './event-details';
import { EventFormatSchema } from './events';

export const ReassignmentCommandSchema = z.object({
  command: z.union([AssignCommandSchema, UnassignCommandSchema, z.object({ Empty: EmptyCommandSchema })]),
});

export const ReassignmentCommandsSchema = z.object({
  workflowId: z.string().optional(),
  userId: z.string(),
  commandId: z.string(),
  submitter: z.string(),
  submissionId: z.string().optional(),
  commands: z.array(ReassignmentCommandSchema),
});

export const SubmitReassignmentRequestSchema = z.object({
  reassignmentCommands: ReassignmentCommandsSchema,
});

export const SubmitReassignmentResponseSchema = z.object({});

export const SubmitAndWaitForReassignmentRequestSchema = z.object({
  reassignmentCommands: ReassignmentCommandsSchema,
  eventFormat: EventFormatSchema.optional(),
});

export const JsAssignmentEventSchema = z.object({
  source: z.string(),
  target: z.string(),
  reassignmentId: z.string(),
  submitter: z.string(),
  reassignmentCounter: z.number(),
  createdEvent: CreatedEventDetailsSchema,
});

export const JsUnassignedEventSchema = z.object({
  value: UnassignedEventDetailsSchema,
});

export const JsReassignmentEventSchema = z.union([
  z.object({ JsAssignmentEvent: JsAssignmentEventSchema }),
  z.object({ JsUnassignedEvent: JsUnassignedEventSchema }),
]);

export const JsReassignmentSchema = z.looseObject({
  updateId: z.string(),
  commandId: z.string().optional(),
  workflowId: z.string().optional(),
  offset: z.number(),
  events: z.array(JsReassignmentEventSchema),
  /** Wire may send `null`; outputs normalize to `undefined`. */
  traceContext: ledgerNullableOptionalResponseField(TraceContextSchema),
  recordTime: z.string(),
  synchronizerId: z.string(),
  /**
   * Traffic cost paid by this participant for the (un)assignment request (`Option[Long]`). Wire may send number, digit
   * string, or `null`; outputs normalize to digit string or `undefined`.
   */
  paidTrafficCost: ledgerOptionalPaidTrafficCostSchema,
});

export const JsSubmitAndWaitForReassignmentResponseSchema = z.object({
  reassignment: JsReassignmentSchema,
});

export type ReassignmentCommand = z.infer<typeof ReassignmentCommandSchema>;
export type ReassignmentCommands = z.infer<typeof ReassignmentCommandsSchema>;
export type SubmitReassignmentRequest = z.infer<typeof SubmitReassignmentRequestSchema>;
export type SubmitReassignmentResponse = z.infer<typeof SubmitReassignmentResponseSchema>;
export type SubmitAndWaitForReassignmentRequest = z.infer<typeof SubmitAndWaitForReassignmentRequestSchema>;
export type JsAssignmentEvent = z.infer<typeof JsAssignmentEventSchema>;
export type JsUnassignedEvent = z.infer<typeof JsUnassignedEventSchema>;
export type JsReassignmentEvent = z.infer<typeof JsReassignmentEventSchema>;
export type JsReassignment = z.infer<typeof JsReassignmentSchema>;
export type JsSubmitAndWaitForReassignmentResponse = z.infer<typeof JsSubmitAndWaitForReassignmentResponseSchema>;
