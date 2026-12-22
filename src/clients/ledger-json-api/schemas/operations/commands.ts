import { z } from 'zod';
import { CompositeCommandSchema, DeduplicationPeriodSchema, DisclosedContractSchema } from '../api/commands';
import { ReassignmentCommandSchema } from '../api/reassignment';
import { MinLedgerTimeRelSchema, PrefetchContractKeySchema, TraceContextSchema } from '../common';
import { NonEmptyStringSchema } from './base';
import { OperationEventFormatSchema, TransactionFormatSchema } from './updates';

/** Shared by submit-and-wait and async submit. */
const BaseCommandParamsSchema = z.object({
  commands: z.array(CompositeCommandSchema),
  /** Unique identifier for the command (auto-generated if omitted). */
  commandId: NonEmptyStringSchema.optional(),
  /** Parties on whose behalf the command is executed (defaults to client's party ID). */
  actAs: z.array(NonEmptyStringSchema).optional(),
  /** Optional if using authentication. */
  userId: NonEmptyStringSchema.optional(),
  readAs: z.array(NonEmptyStringSchema).optional(),
  workflowId: NonEmptyStringSchema.optional(),
  deduplicationPeriod: DeduplicationPeriodSchema.optional(),
  minLedgerTimeAbs: NonEmptyStringSchema.optional(),
  minLedgerTimeRel: MinLedgerTimeRelSchema.optional(),
  submissionId: NonEmptyStringSchema.optional(),
  traceContext: TraceContextSchema.optional(),
  disclosedContracts: z.array(DisclosedContractSchema).optional(),
  synchronizerId: NonEmptyStringSchema.optional(),
  packageIdSelectionPreference: z.array(NonEmptyStringSchema).optional(),
  prefetchContractKeys: z.array(PrefetchContractKeySchema).optional(),
});

const BaseReassignmentCommandSchema = z.object({
  workflowId: NonEmptyStringSchema.optional(),
  /** Optional if using authentication. */
  userId: NonEmptyStringSchema.optional(),
  commandId: NonEmptyStringSchema,
  submitter: NonEmptyStringSchema,
  submissionId: NonEmptyStringSchema.optional(),
  commands: z.array(ReassignmentCommandSchema),
});

export const SubmitAndWaitParamsSchema = BaseCommandParamsSchema;

export const SubmitAndWaitForTransactionParamsSchema = BaseCommandParamsSchema.extend({
  transactionFormat: TransactionFormatSchema.optional(),
});

export const SubmitAndWaitForReassignmentParamsSchema = z.object({
  reassignmentCommands: BaseReassignmentCommandSchema,
  eventFormat: OperationEventFormatSchema.optional(),
});

export const AsyncSubmitParamsSchema = BaseCommandParamsSchema;

export const AsyncSubmitReassignmentParamsSchema = z.object({
  reassignmentCommands: BaseReassignmentCommandSchema,
});

export const CompletionsParamsSchema = z.object({
  userId: NonEmptyStringSchema,
  parties: z.array(NonEmptyStringSchema),
  beginExclusive: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).optional(),
  /** Milliseconds. */
  streamIdleTimeoutMs: z.number().int().min(1).optional(),
});

export type SubmitAndWaitParams = z.infer<typeof SubmitAndWaitParamsSchema>;
export type SubmitAndWaitForTransactionParams = z.infer<typeof SubmitAndWaitForTransactionParamsSchema>;
export type SubmitAndWaitForReassignmentParams = z.infer<typeof SubmitAndWaitForReassignmentParamsSchema>;
export type AsyncSubmitParams = z.infer<typeof AsyncSubmitParamsSchema>;
export type AsyncSubmitReassignmentParams = z.infer<typeof AsyncSubmitReassignmentParamsSchema>;
export type CompletionsParams = z.infer<typeof CompletionsParamsSchema>;
