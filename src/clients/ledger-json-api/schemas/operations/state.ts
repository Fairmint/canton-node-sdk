import { z } from 'zod';
import { NonEmptyStringSchema } from './base';

export const GetActiveContractsParamsSchema = z.object({
  /** Offset of the snapshot. Defaults to the ledger end. */
  activeAtOffset: z.number().optional(),
  limit: z.number().optional(),
  /** Milliseconds without new elements after which the result is sent. */
  streamIdleTimeoutMs: z.number().optional(),
  parties: z.array(z.string()).optional(),
  templateIds: z.array(z.string()).optional(),
  verbose: z.boolean().optional(),
});

export const GetConnectedSynchronizersParamsSchema = z.object({
  party: NonEmptyStringSchema,
  participantId: z.string().optional(),
});

export const GetLedgerEndParamsSchema = z.object({});

export const GetLatestPrunedOffsetsParamsSchema = z.object({});

export type GetActiveContractsParams = z.infer<typeof GetActiveContractsParamsSchema>;
export type GetConnectedSynchronizersParams = z.infer<typeof GetConnectedSynchronizersParamsSchema>;
export type GetLedgerEndParams = z.infer<typeof GetLedgerEndParamsSchema>;
export type GetLatestPrunedOffsetsParams = z.infer<typeof GetLatestPrunedOffsetsParamsSchema>;
