import { z } from 'zod';

export const CreateAnsEntryRequestSchema = z.object({
  name: z.string(),
  url: z.string(),
  description: z.string(),
});

export const CreateAnsEntryResponseSchema = z.object({
  name: z.string(),
  url: z.string(),
  description: z.string(),
  entryContextCid: z.string(),
  subscriptionRequestCid: z.string(),
});

export const AnsEntrySchema = z
  .object({
    name: z.string(),
    url: z.string(),
    description: z.string(),
    party: z.string().optional(),
    entry_context_cid: z.string().optional(),
  })
  .passthrough();

export const ListAnsEntriesResponseSchema = z.object({
  entries: z.array(AnsEntrySchema),
});

export const ListAnsEntriesProxyResponseSchema = z.object({
  entries: z.array(AnsEntrySchema),
});

export const LookupAnsEntryByNameResponseSchema = z.object({
  entry: AnsEntrySchema,
});

export const LookupAnsEntryByPartyResponseSchema = z.object({
  entry: AnsEntrySchema,
});

export const GetAnsRulesRequestSchema = z.object({
  name: z.string(),
});

export const AnsRuleSchema = z
  .object({
    name: z.string().optional(),
    description: z.string().optional(),
  })
  .passthrough();

export const GetAnsRulesResponseSchema = z.object({
  rules: z.array(AnsRuleSchema),
});

export type CreateAnsEntryRequest = z.infer<typeof CreateAnsEntryRequestSchema>;
export type CreateAnsEntryResponse = z.infer<typeof CreateAnsEntryResponseSchema>;
export type AnsEntry = z.infer<typeof AnsEntrySchema>;
export type ListAnsEntriesResponse = z.infer<typeof ListAnsEntriesResponseSchema>;
export type ListAnsEntriesProxyResponse = z.infer<typeof ListAnsEntriesProxyResponseSchema>;
export type LookupAnsEntryByNameResponse = z.infer<typeof LookupAnsEntryByNameResponseSchema>;
export type LookupAnsEntryByPartyResponse = z.infer<typeof LookupAnsEntryByPartyResponseSchema>;
export type GetAnsRulesRequest = z.infer<typeof GetAnsRulesRequestSchema>;
export type AnsRule = z.infer<typeof AnsRuleSchema>;
export type GetAnsRulesResponse = z.infer<typeof GetAnsRulesResponseSchema>;
