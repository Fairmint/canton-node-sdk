import { z } from 'zod';

const InterfaceFilterContentSchema = z.object({
  interfaceId: z.string(),
  includeInterfaceView: z.boolean(),
  includeCreatedEventBlob: z.boolean(),
});

const TemplateFilterContentSchema = z.object({
  templateId: z.string(),
  includeCreatedEventBlob: z.boolean(),
});

const WildcardFilterContentSchema = z.object({
  includeCreatedEventBlob: z.boolean(),
});

export const IdentifierFilterSchema = z.union([
  z.object({ Empty: z.object({}) }),
  z.object({
    InterfaceFilter: z.object({
      value: InterfaceFilterContentSchema,
    }),
  }),
  z.object({
    TemplateFilter: z.object({
      value: TemplateFilterContentSchema,
    }),
  }),
  z.object({
    WildcardFilter: z.object({
      value: WildcardFilterContentSchema,
    }),
  }),
]);

export type IdentifierFilter = z.infer<typeof IdentifierFilterSchema>;

export const CumulativeFilterSchema = z.object({
  identifierFilter: IdentifierFilterSchema,
});

export type CumulativeFilter = z.infer<typeof CumulativeFilterSchema>;

export const FiltersForAnyPartySchema = z
  .object({
    cumulative: z.array(CumulativeFilterSchema),
  })
  .optional();

export type FiltersForAnyParty = z.infer<typeof FiltersForAnyPartySchema>;

export const OperationEventFormatSchema = z.object({
  filtersByParty: z.record(
    z.string(),
    z.object({
      cumulative: z.array(CumulativeFilterSchema),
    })
  ),
  filtersForAnyParty: FiltersForAnyPartySchema,
  verbose: z.boolean().optional(),
});

export type OperationEventFormat = z.infer<typeof OperationEventFormatSchema>;

export const TransactionShapeSchema = z.union([
  /** Create and archive events only: enough to maintain an accurate active contract set. */
  z.literal('TRANSACTION_SHAPE_ACS_DELTA'),
  /** Creates and every exercise, consuming or not. */
  z.literal('TRANSACTION_SHAPE_LEDGER_EFFECTS'),
]);

export type TransactionShape = z.infer<typeof TransactionShapeSchema>;

export const TransactionFormatSchema = z.object({
  eventFormat: OperationEventFormatSchema,
  transactionShape: TransactionShapeSchema,
});

export type TransactionFormat = z.infer<typeof TransactionFormatSchema>;

export const UpdateFormatSchema = z.object({
  includeTransactions: TransactionFormatSchema.optional(),
  includeReassignments: OperationEventFormatSchema.optional(),
  includeTopologyEvents: z
    .object({
      includeParticipantAuthorizationEvents: z
        .object({
          parties: z.array(z.string()).optional(),
        })
        .optional(),
    })
    .optional(),
});

export type UpdateFormat = z.infer<typeof UpdateFormatSchema>;

export const GetUpdatesParamsSchema = z.object({
  /** Exclusive lower offset (non-negative integer). */
  beginExclusive: z.number(),
  /** Inclusive upper offset. */
  endInclusive: z.number().optional(),
  limit: z.number().optional(),
  /** Milliseconds without new elements after which the result is sent. */
  streamIdleTimeoutMs: z.number().optional(),
  updateFormat: UpdateFormatSchema,
});

export const GetUpdateByOffsetParamsSchema = z.object({
  offset: z.number(),
  updateFormat: UpdateFormatSchema,
});

export const GetUpdateByIdParamsSchema = z.object({
  updateId: z.string(),
  requestingParties: z.array(z.string()).optional(),
});

export type GetUpdatesParams = z.infer<typeof GetUpdatesParamsSchema>;
export type GetUpdateByOffsetParams = z.infer<typeof GetUpdateByOffsetParamsSchema>;
export type GetUpdateByIdParams = z.infer<typeof GetUpdateByIdParamsSchema>;
