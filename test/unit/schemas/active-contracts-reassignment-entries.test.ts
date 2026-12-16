import { decodeActiveContractsFrame } from '../../../src/clients/ledger-json-api/operations/v2/state/active-contracts-request';
import type { JsGetActiveContractsResponseItem } from '../../../src/clients/ledger-json-api/schemas/api/state';

const CONTRACT_ID = `00${'ab'.repeat(32)}`;
const PACKAGE_ID = '12'.repeat(32);
const PARTY = 'holder::1220aaaa';

const createdEvent = {
  offset: 42,
  nodeId: 0,
  contractId: CONTRACT_ID,
  templateId: `${PACKAGE_ID}:Splice.Amulet:Amulet`,
  createArgument: { owner: PARTY },
  createdEventBlob: '',
  witnessParties: [PARTY],
  signatories: [PARTY],
  observers: [],
  createdAt: '2026-12-16T12:00:00.000000Z',
  packageName: 'splice-amulet',
  representativePackageId: PACKAGE_ID,
  acsDelta: true,
};

const reassignment = {
  source: 'global-domain::1220source',
  target: 'private-domain::1220target',
  reassignmentId: 'reassignment-1',
  reassignmentCounter: 1,
};

function decodedItem(contractEntry: Record<string, unknown>): JsGetActiveContractsResponseItem['contractEntry'] {
  const frame = decodeActiveContractsFrame({ contractEntry });
  if (!('item' in frame)) throw frame.error;
  return frame.item.contractEntry;
}

describe('active-contracts reassignment entries', () => {
  // Shapes follow the Ledger JSON API OpenAPI: JsIncompleteAssigned -> JsAssignedEvent, JsIncompleteUnassigned.
  test('reads a contract that is partway through an assignment', () => {
    const entry = decodedItem({
      JsIncompleteAssigned: { assignedEvent: { ...reassignment, submitter: PARTY, createdEvent } },
    });

    expect(entry).toMatchObject({
      JsIncompleteAssigned: { assignedEvent: { ...reassignment, submitter: PARTY, createdEvent } },
    });
  });

  test('reads an assignment the repair service made, which has no submitter', () => {
    const entry = decodedItem({ JsIncompleteAssigned: { assignedEvent: { ...reassignment, createdEvent } } });

    expect('JsIncompleteAssigned' in entry && entry.JsIncompleteAssigned.assignedEvent.createdEvent.contractId).toBe(
      CONTRACT_ID
    );
  });

  test('reads an unassignment the repair service made, which has no submitter', () => {
    const entry = decodedItem({
      JsIncompleteUnassigned: {
        createdEvent,
        unassignedEvent: {
          ...reassignment,
          offset: 43,
          nodeId: 0,
          contractId: CONTRACT_ID,
          templateId: createdEvent.templateId,
          packageName: 'splice-amulet',
          witnessParties: [PARTY],
        },
      },
    });

    expect('JsIncompleteUnassigned' in entry && entry.JsIncompleteUnassigned.unassignedEvent.contractId).toBe(
      CONTRACT_ID
    );
  });

  // Scala Option.None can arrive as JSON null; parse it as absent rather than failing the whole read.
  test('reads a null submitter on an assignment as absent', () => {
    const entry = decodedItem({
      JsIncompleteAssigned: { assignedEvent: { ...reassignment, submitter: null, createdEvent } },
    });

    expect('JsIncompleteAssigned' in entry && entry.JsIncompleteAssigned.assignedEvent.submitter).toBeUndefined();
  });

  test('reads a null submitter on an unassignment as absent', () => {
    const entry = decodedItem({
      JsIncompleteUnassigned: {
        createdEvent,
        unassignedEvent: {
          ...reassignment,
          submitter: null,
          offset: 43,
          nodeId: 0,
          contractId: CONTRACT_ID,
          templateId: createdEvent.templateId,
          packageName: 'splice-amulet',
          witnessParties: [PARTY],
        },
      },
    });

    expect('JsIncompleteUnassigned' in entry && entry.JsIncompleteUnassigned.unassignedEvent.submitter).toBeUndefined();
  });

  test('rejects an assigned event without the created event it must carry', () => {
    const frame = decodeActiveContractsFrame({
      contractEntry: {
        JsIncompleteAssigned: {
          assignedEvent: { ...reassignment, offset: 42, nodeId: 0, contractId: CONTRACT_ID, packageName: 'x' },
        },
      },
    });

    expect(frame).toEqual({
      error: expect.objectContaining({ message: 'Unexpected active-contracts WebSocket message' }),
    });
  });
});
