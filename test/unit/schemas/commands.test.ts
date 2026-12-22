import {
  CommandRequestSchema,
  CommandSchema,
  CreateCommandSchema,
  DisclosedContractSchema,
  ExerciseCommandSchema,
} from '../../../src/clients/ledger-json-api/schemas/api/commands';

describe('Command Schemas', () => {
  describe('CreateCommandSchema', () => {
    it('validates create command with nested arguments', () => {
      const result = CreateCommandSchema.safeParse({
        CreateCommand: {
          templateId: '#package:Module:Template',
          createArguments: {
            nested: { inner: 'value' },
            array: [1, 2, 3],
            bool: true,
            nullable: null,
          },
        },
      });
      expect(result.success).toBe(true);
    });

    it('rejects create command without templateId', () => {
      const result = CreateCommandSchema.safeParse({
        CreateCommand: {
          createArguments: { field: 'value' },
        },
      });
      expect(result.success).toBe(false);
    });
  });

  describe('ExerciseCommandSchema', () => {
    it('validates exercise command with arguments', () => {
      const result = ExerciseCommandSchema.safeParse({
        ExerciseCommand: {
          templateId: '#splice-amulet:Splice.Amulet:TransferOffer',
          contractId: '00abc123def456...',
          choice: 'TransferOffer_Accept',
          choiceArgument: {
            acceptingParty: 'alice::123',
          },
        },
      });
      expect(result.success).toBe(true);
    });

    it('rejects exercise command without required fields', () => {
      const result = ExerciseCommandSchema.safeParse({
        ExerciseCommand: {
          templateId: '#package:Module:Template',
        },
      });
      expect(result.success).toBe(false);
    });
  });

  describe('CommandSchema', () => {
    it('rejects unknown command type', () => {
      const result = CommandSchema.safeParse({
        UnknownCommand: {},
      });
      expect(result.success).toBe(false);
    });
  });

  describe('DisclosedContractSchema', () => {
    it('validates disclosed contract', () => {
      const result = DisclosedContractSchema.safeParse({
        templateId: '#package:Module:Template',
        contractId: '00abc123...',
        createdEventBlob: 'base64blob==',
        synchronizerId: 'synchronizer::abc123',
      });
      expect(result.success).toBe(true);
    });

    it('rejects disclosed contract with missing fields', () => {
      const result = DisclosedContractSchema.safeParse({
        templateId: '#package:Module:Template',
      });
      expect(result.success).toBe(false);
    });
  });

  describe('CommandRequestSchema', () => {
    it('validates a full command request with both command variants', () => {
      const result = CommandRequestSchema.safeParse({
        commands: [
          {
            CreateCommand: {
              templateId: '#package:Module:Template',
              createArguments: { field: 'value' },
            },
          },
          {
            ExerciseCommand: {
              templateId: '#package:Module:Template',
              contractId: 'contract123',
              choice: 'Accept',
              choiceArgument: {},
            },
          },
        ],
        commandId: 'cmd-456',
        actAs: ['alice::123'],
        readAs: ['bob::456'],
        disclosedContracts: [
          {
            templateId: '#package:Module:Template',
            contractId: 'disclosed123',
            createdEventBlob: 'blob==',
            synchronizerId: 'sync::123',
          },
        ],
      });
      expect(result.success).toBe(true);
    });

    it('accepts an empty commands list', () => {
      const result = CommandRequestSchema.safeParse({
        commands: [],
        commandId: 'empty-cmd',
        actAs: ['alice::123'],
      });
      expect(result.success).toBe(true);
    });

    it('rejects command request without actAs', () => {
      const result = CommandRequestSchema.safeParse({
        commands: [
          {
            CreateCommand: {
              templateId: '#package:Module:Template',
              createArguments: {},
            },
          },
        ],
        commandId: 'cmd-no-actas',
      });
      expect(result.success).toBe(false);
    });
  });
});
