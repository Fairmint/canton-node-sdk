import { z } from 'zod';
import { RecordSchema } from '../base';
import { LedgerJsonValueSchema, ledgerNullableOptionalResponseField } from '../wire';
import { JsInterfaceViewSchema } from './interface-view';

export * from './interface-view';

/** `z.looseObject` keeps wire fields this schema does not name. */
export const CreatedEventDetailsSchema = z.looseObject({
  offset: z.number(),
  nodeId: z.number(),
  contractId: z.string(),
  templateId: z.string(),
  /**
   * Any Daml JSON value. Wire `null` (absent key, or a present Daml `Optional.None` key) becomes `undefined`; use
   * `LedgerCreatedEventSchema`, which checks `contractKeyHash`, when the two must be told apart.
   */
  contractKey: ledgerNullableOptionalResponseField(LedgerJsonValueSchema),
  /** Canonical Base64 encoding of a 32-byte contract-key hash when a key is present. */
  contractKeyHash: z.string().optional(),
  /** Arguments used to create the contract (Daml create args are always a record). */
  createArgument: RecordSchema,
  /** Absent when `includeCreatedEventBlob` is false. */
  createdEventBlob: z.string().optional(),
  interfaceViews: z.array(JsInterfaceViewSchema).optional().default([]),
  witnessParties: z.array(z.string()),
  signatories: z.array(z.string()),
  observers: z.array(z.string()).optional(),
  createdAt: z.string(),
  packageName: z.string(),
  /** Package-id used to render create arguments / interface views. */
  representativePackageId: z.string().optional(),
  /** Whether this create contributes to an ACS delta projection. */
  acsDelta: z.boolean().optional(),
  implementedInterfaces: z.array(z.string()).optional(),
});

export const ArchivedEventDetailsSchema = z.looseObject({
  offset: z.number(),
  nodeId: z.number(),
  contractId: z.string(),
  templateId: z.string(),
  witnessParties: z.array(z.string()),
  packageName: z.string(),
  implementedInterfaces: z.array(z.string()).optional(),
});

/** Sent only with the `TRANSACTION_SHAPE_LEDGER_EFFECTS` transaction shape. */
export const ExercisedEventDetailsSchema = z.looseObject({
  offset: z.number(),
  nodeId: z.number(),
  contractId: z.string(),
  templateId: z.string(),
  /** Interface ID if the choice was exercised via an interface. Wire may send `null`. */
  interfaceId: ledgerNullableOptionalResponseField(z.string()),
  choice: z.string(),
  /** Arguments passed to the exercised choice (Daml choice args are always a record). */
  choiceArgument: RecordSchema,
  actingParties: z.array(z.string()),
  consuming: z.boolean(),
  witnessParties: z.array(z.string()),
  /** Upper bound of descendant node IDs in the transaction tree. */
  lastDescendantNodeId: z.number(),
  /** Result returned by the exercised choice (any Daml JSON value). */
  exerciseResult: LedgerJsonValueSchema.optional(),
  packageName: z.string(),
  implementedInterfaces: z.array(z.string()).optional(),
  /** Whether this exercise contributes to an ACS delta projection. */
  acsDelta: z.boolean().optional(),
});

/**
 * Assigned event details (`JsAssignedEvent`). The contract's offset, node id, ids and package name are on
 * `createdEvent`, not on the assigned event itself.
 */
export const AssignedEventDetailsSchema = z.looseObject({
  source: z.string(),
  target: z.string(),
  reassignmentId: z.string(),
  /** Party the assignment was submitted for. Absent when the assignment happened offline through the repair service. */
  submitter: ledgerNullableOptionalResponseField(z.string()),
  reassignmentCounter: z.number(),
  /** The assigned contract's created event, at the assignment's offset. */
  createdEvent: CreatedEventDetailsSchema,
});

export const UnassignedEventDetailsSchema = z.looseObject({
  offset: z.number(),
  nodeId: z.number(),
  contractId: z.string(),
  templateId: z.string(),
  source: z.string(),
  target: z.string(),
  reassignmentId: z.string(),
  /** Party the unassignment was submitted for. Absent when it happened offline through the repair service. */
  submitter: ledgerNullableOptionalResponseField(z.string()),
  reassignmentCounter: z.number(),
  packageName: z.string(),
});

export const EmptyCommandSchema = z.object({});

export const StatusDetailsSchema = z.object({
  code: z.number(),
  message: z.string(),
  details: RecordSchema.optional(),
});

export type CreatedEventDetails = z.infer<typeof CreatedEventDetailsSchema>;
export type ArchivedEventDetails = z.infer<typeof ArchivedEventDetailsSchema>;
export type ExercisedEventDetails = z.infer<typeof ExercisedEventDetailsSchema>;
export type AssignedEventDetails = z.infer<typeof AssignedEventDetailsSchema>;
export type UnassignedEventDetails = z.infer<typeof UnassignedEventDetailsSchema>;
export type EmptyCommand = z.infer<typeof EmptyCommandSchema>;
export type StatusDetails = z.infer<typeof StatusDetailsSchema>;
