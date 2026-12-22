import { z } from 'zod';
import { ApiFeaturesSchema } from '../common';
import {
  ArchivedEventDetailsSchema,
  AssignedEventDetailsSchema,
  CreatedEventDetailsSchema,
  UnassignedEventDetailsSchema,
} from './event-details';
import { EventFormatSchema } from './events';

export const GetActiveContractsRequestSchema = z.object({
  activeAtOffset: z.number(),
  eventFormat: EventFormatSchema,
});

export const JsActiveContractSchema = z.object({
  createdEvent: CreatedEventDetailsSchema,
  synchronizerId: z.string(),
  reassignmentCounter: z.number(),
});

export const JsArchivedSchema = z.object({
  archivedEvent: ArchivedEventDetailsSchema,
  synchronizerId: z.string(),
});

export const JsIncompleteAssignedSchema = z.object({
  assignedEvent: AssignedEventDetailsSchema,
});

export const JsIncompleteUnassignedSchema = z.object({
  createdEvent: CreatedEventDetailsSchema,
  unassignedEvent: UnassignedEventDetailsSchema,
});

export const JsEmptySchema = z.object({});

export const JsContractEntrySchema = z.union([
  z.object({ JsActiveContract: JsActiveContractSchema }),
  z.object({ JsEmpty: JsEmptySchema }),
  z.object({ JsIncompleteAssigned: JsIncompleteAssignedSchema }),
  z.object({ JsIncompleteUnassigned: JsIncompleteUnassignedSchema }),
]);

export const JsGetActiveContractsResponseItemSchema = z.object({
  workflowId: z.string().optional(),
  contractEntry: JsContractEntrySchema,
});

export const JsGetActiveContractsResponseSchema = z.array(JsGetActiveContractsResponseItemSchema);

export const GetLedgerEndResponseSchema = z.object({
  offset: z.number(),
});

export const GetLatestPrunedOffsetsResponseSchema = z.object({
  participantPrunedUpToInclusive: z.number(),
  allDivulgedContractsPrunedUpToInclusive: z.number(),
});

export const ConnectedSynchronizerSchema = z.object({
  synchronizerAlias: z.string(),
  synchronizerId: z.string(),
  permission: z.string(),
});

export const GetConnectedSynchronizersResponseSchema = z.object({
  connectedSynchronizers: z.array(ConnectedSynchronizerSchema),
});

export const GetLedgerApiVersionResponseSchema = z.object({
  version: z.string(),
  features: ApiFeaturesSchema.optional(),
});

export type GetActiveContractsRequest = z.infer<typeof GetActiveContractsRequestSchema>;
export type JsActiveContract = z.infer<typeof JsActiveContractSchema>;
export type JsArchived = z.infer<typeof JsArchivedSchema>;
export type JsIncompleteAssigned = z.infer<typeof JsIncompleteAssignedSchema>;
export type JsIncompleteUnassigned = z.infer<typeof JsIncompleteUnassignedSchema>;
export type JsEmpty = z.infer<typeof JsEmptySchema>;
export type JsContractEntry = z.infer<typeof JsContractEntrySchema>;
export type JsGetActiveContractsResponseItem = z.infer<typeof JsGetActiveContractsResponseItemSchema>;
export type JsGetActiveContractsResponse = z.infer<typeof JsGetActiveContractsResponseSchema>;
export type GetLedgerEndResponse = z.infer<typeof GetLedgerEndResponseSchema>;
export type GetLatestPrunedOffsetsResponse = z.infer<typeof GetLatestPrunedOffsetsResponseSchema>;
export type ConnectedSynchronizer = z.infer<typeof ConnectedSynchronizerSchema>;
export type GetConnectedSynchronizersResponse = z.infer<typeof GetConnectedSynchronizersResponseSchema>;
export type GetLedgerApiVersionResponse = z.infer<typeof GetLedgerApiVersionResponseSchema>;
