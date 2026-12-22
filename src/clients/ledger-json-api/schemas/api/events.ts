import { z } from 'zod';
import { RecordSchema } from '../base';
import { CumulativeFilterSchema } from '../operations/updates';
import { JsInterfaceViewSchema } from './interface-view';

export const FiltersSchema = z
  .object({
    /** Filters add up: each interface, template or wildcard filter selects more events. */
    cumulative: z.array(CumulativeFilterSchema).optional(),
  })
  .strict();

export const EventFormatSchema = z
  .object({
    /** Include record field labels and type ids in values. */
    verbose: z.boolean(),
    /** Event filters by party ID. */
    filtersByParty: z.record(z.string(), FiltersSchema).optional(),
    includeCreatedEventBlob: z.boolean().optional(),
    includeInterfaceViews: z.boolean().optional(),
  })
  .strict();

export const EventsByContractIdRequestSchema = z
  .object({
    contractId: z.string(),
    eventFormat: EventFormatSchema,
  })
  .strict();

export const CreatedEventSchema = z
  .object({
    createdEvent: z
      .object({
        offset: z.number(),
        nodeId: z.number(),
        contractId: z.string(),
        templateId: z.string(),
        contractKey: z.string().nullable(),
        createArgument: RecordSchema,
        createdEventBlob: z.string(),
        interfaceViews: z.array(JsInterfaceViewSchema).optional().default([]),
        witnessParties: z.array(z.string()),
        signatories: z.array(z.string()),
        observers: z.array(z.string()),
        createdAt: z.string(),
        packageName: z.string(),
      })
      .strict(),
    synchronizerId: z.string(),
  })
  .strict();

export const ArchivedEventSchema = z
  .object({
    archivedEvent: z
      .object({
        offset: z.number(),
        nodeId: z.number(),
        contractId: z.string(),
        templateId: z.string(),
        witnessParties: z.array(z.string()),
        packageName: z.string(),
        implementedInterfaces: z.array(z.string()),
      })
      .strict(),
    synchronizerId: z.string(),
  })
  .strict();

export const EventsByContractIdResponseSchema = z
  .object({
    created: CreatedEventSchema.optional(),
    archived: ArchivedEventSchema.optional(),
  })
  .strict()
  .refine((data) => data.created ?? data.archived, {
    message: 'EventsByContractIdResponse must have at least one of: created, archived',
  });

export type Filters = z.infer<typeof FiltersSchema>;
export type EventFormat = z.infer<typeof EventFormatSchema>;
export type EventsByContractIdRequest = z.infer<typeof EventsByContractIdRequestSchema>;
export type CreatedEvent = z.infer<typeof CreatedEventSchema>;
export type ArchivedEvent = z.infer<typeof ArchivedEventSchema>;
export type { EventsByContractIdResponse } from '../../operations/v2/events/get-events-by-contract-id';
