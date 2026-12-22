import { z } from 'zod';
import { RecordSchema } from './base';
import { ledgerNullableOptionalResponseField } from './wire';

export const DarFileSchema = z.instanceof(Buffer);

/**
 * Trace context for distributed tracing. The Ledger JSON API often sends absent W3C fields as `null`; outputs expose
 * them as `undefined`.
 */
export const TraceContextSchema = z.looseObject({
  traceparent: ledgerNullableOptionalResponseField(z.string()),
  tracestate: ledgerNullableOptionalResponseField(z.string()),
  traceId: ledgerNullableOptionalResponseField(z.string()),
  spanId: ledgerNullableOptionalResponseField(z.string()),
  parentSpanId: ledgerNullableOptionalResponseField(z.string()),
  metadata: ledgerNullableOptionalResponseField(z.record(z.string(), z.string())),
});

export const DeduplicationDurationSchema = z.object({
  seconds: z.number(),
});

export const DeduplicationOffsetSchema = z.object({
  offset: z.number(),
});

export const EmptyDeduplicationSchema = z.object({});

export const MinLedgerTimeRelSchema = z.object({
  seconds: z.number(),
});

export const PrefetchContractKeySchema = z.object({
  templateId: z.string(),
  contractKey: RecordSchema,
});

export const UpdateMaskSchema = z.object({
  paths: z.array(z.string()),
});

export const ExperimentalFeaturesSchema = z.object({
  staticTime: z.object({
    supported: z.boolean(),
  }),
  commandInspectionService: z.object({
    supported: z.boolean(),
  }),
});

export const UserManagementFeaturesSchema = z.object({
  supported: z.boolean(),
  maxRightsPerUser: z.number(),
  maxUsersPageSize: z.number(),
});

export const PartyManagementFeaturesSchema = z.object({
  maxPartiesPageSize: z.number(),
});

export const DurationSchema = z.object({
  seconds: z.number(),
  nanos: z.number(),
});

export const OffsetCheckpointFeaturesSchema = z.object({
  maxOffsetCheckpointEmissionDelay: DurationSchema,
});

export const ApiFeaturesSchema = z.object({
  experimental: ExperimentalFeaturesSchema,
  userManagement: UserManagementFeaturesSchema,
  partyManagement: PartyManagementFeaturesSchema,
  offsetCheckpoint: OffsetCheckpointFeaturesSchema,
});

export type DarFile = z.infer<typeof DarFileSchema>;
export type TraceContext = z.infer<typeof TraceContextSchema>;
export type DeduplicationDuration = z.infer<typeof DeduplicationDurationSchema>;
export type DeduplicationOffset = z.infer<typeof DeduplicationOffsetSchema>;
export type EmptyDeduplication = z.infer<typeof EmptyDeduplicationSchema>;
export type MinLedgerTimeRel = z.infer<typeof MinLedgerTimeRelSchema>;
export type PrefetchContractKey = z.infer<typeof PrefetchContractKeySchema>;
export type UpdateMask = z.infer<typeof UpdateMaskSchema>;
export type ExperimentalFeatures = z.infer<typeof ExperimentalFeaturesSchema>;
export type UserManagementFeatures = z.infer<typeof UserManagementFeaturesSchema>;
export type PartyManagementFeatures = z.infer<typeof PartyManagementFeaturesSchema>;
export type Duration = z.infer<typeof DurationSchema>;
export type OffsetCheckpointFeatures = z.infer<typeof OffsetCheckpointFeaturesSchema>;
export type ApiFeatures = z.infer<typeof ApiFeaturesSchema>;
