import {
  AsyncSubmitReassignmentParamsSchema,
  SubmitAndWaitForReassignmentParamsSchema,
  SubmitAndWaitForTransactionParamsSchema,
  SubmitAndWaitParamsSchema,
} from '../../../src/clients/ledger-json-api/schemas/operations/commands';

const unassign = {
  UnassignCommand: {
    value: {
      contractId: 'cid-1',
      source: 'sync-a::1220',
      target: 'sync-b::1220',
      overrideSourceValidationPackageId: 'pkg-source',
      overrideTargetValidationPackageId: 'pkg-target',
    },
  },
};
const assign = { AssignCommand: { value: { reassignmentId: 'r-1', source: 'sync-a::1220', target: 'sync-b::1220' } } };

const reassignment = (command: unknown): unknown => ({
  reassignmentCommands: { commandId: 'cmd-1', submitter: 'party-1', commands: [{ command }] },
});

describe('Ledger API 3.7 reassignment commands', () => {
  it('takes assign and unassign commands with their fields under value, and the 3.7 override package ids', () => {
    for (const schema of [SubmitAndWaitForReassignmentParamsSchema, AsyncSubmitReassignmentParamsSchema]) {
      expect(schema.safeParse(reassignment(unassign)).success).toBe(true);
      expect(schema.safeParse(reassignment(assign)).success).toBe(true);
      expect(schema.safeParse(reassignment({ Empty: {} })).success).toBe(true);
    }
  });

  it('refuses the pre-3.7 shape without the value wrapper', () => {
    expect(
      SubmitAndWaitForReassignmentParamsSchema.safeParse(
        reassignment({ UnassignCommand: { contractId: 'cid-1', source: 'a', target: 'b' } })
      ).success
    ).toBe(false);
    expect(
      SubmitAndWaitForReassignmentParamsSchema.safeParse(
        reassignment({ AssignCommand: { reassignmentId: 'r-1', source: 'a', target: 'b' } })
      ).success
    ).toBe(false);
  });

  it('keeps reassignment commands out of the commands of a submission', () => {
    for (const schema of [SubmitAndWaitParamsSchema, SubmitAndWaitForTransactionParamsSchema]) {
      expect(schema.safeParse({ commands: [unassign] }).success).toBe(false);
      expect(schema.safeParse({ commands: [assign] }).success).toBe(false);
    }
  });
});
