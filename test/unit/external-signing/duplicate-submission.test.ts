/**
 * A submission whose answer was lost and that is sent again is refused as a duplicate: the first copy was accepted, so
 * it may have paid. Nothing the SDK answers may read as "certainly rejected", or an app pays again under a new command
 * id.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { LedgerJsonApiClient } from '../../../src/clients/ledger-json-api';
import { type InteractiveSubmissionExecuteRequest } from '../../../src/clients/ledger-json-api/schemas/api/interactive-submission';
import {
  ApiError,
  CantonRuntime,
  isDefiniteCantonMutationRejection,
  UnknownMutationOutcomeError,
  type ClientConfig,
} from '../../../src/core';
import {
  executeExternalTransactionAndWait,
  type NonEmptyPartySignatures,
} from '../../../src/utils/external-signing/execute-external-transaction';

interface ExecuteBody {
  readonly preparedTransaction: string;
  readonly submissionId: string;
}

/** Canton's JSON error body (`JsCantonError`) for a submission the participant deduplicated. */
function duplicate(code: string, fields: Record<string, unknown>, existingSubmissionId: string): unknown {
  return {
    code,
    cause: 'A command with the given command id has already been successfully processed',
    correlationId: 'corr-1',
    traceId: 'trace-1',
    context: { existing_submission_id: existingSubmissionId, completion_offset: '42' },
    resources: [],
    ...fields,
  };
}

/**
 * A participant stand-in on a local port that deduplicates as Canton does: every accepted command pays once, the first
 * `lostAnswers` answers are lost after the command committed, and a command it already ran is refused with 409. The
 * fake prepared transaction is its command id, in base64.
 */
async function startParticipant(options: {
  readonly lostAnswers: number;
  readonly code?: string;
  readonly fields?: Record<string, unknown>;
}): Promise<{ url: string; paid: Map<string, string>; close: () => Promise<void> }> {
  const { lostAnswers, code = 'DUPLICATE_COMMAND', fields = { errorCategory: 10, grpcCodeValue: 6 } } = options;
  const paid = new Map<string, string>();
  let lost = 0;
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const { preparedTransaction, submissionId } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ExecuteBody;
      const commandId = Buffer.from(preparedTransaction, 'base64').toString('utf8');
      const existing = paid.get(commandId);
      if (existing !== undefined) {
        response.writeHead(409, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(duplicate(code, fields, existing)));
        return;
      }
      paid.set(commandId, submissionId);
      if (lost < lostAnswers) {
        lost += 1;
        request.socket.destroy();
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ updateId: `update-${paid.size}`, completionOffset: 42 }));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    paid,
    close: async () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}

function createLedgerClient(apiUrl: string): LedgerJsonApiClient {
  const config: ClientConfig = {
    network: 'localnet',
    apis: {
      LEDGER_JSON_API: {
        apiUrl,
        auth: { grantType: 'client_credentials', clientId: 'ledger-client', bearerToken: 'static-token' },
      },
    },
  };
  return new LedgerJsonApiClient(new CantonRuntime(config));
}

const PARTY_SIGNATURES = [
  {
    party: 'payer::1220aa',
    signatures: [
      {
        format: 'SIGNATURE_FORMAT_RAW',
        signature: 'c2ln',
        signedBy: '1220aa',
        signingAlgorithmSpec: 'SIGNING_ALGORITHM_SPEC_ED25519',
      },
    ],
  },
] satisfies NonEmptyPartySignatures;

const caught = async (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => {
      throw new Error('Expected the submission to fail');
    },
    (error: unknown) => error
  );

describe('a submission sent again after its answer was lost', () => {
  let participant: Awaited<ReturnType<typeof startParticipant>> | undefined;

  afterEach(async () => {
    await participant?.close();
    participant = undefined;
  });

  it.each([
    ['DUPLICATE_COMMAND', { errorCategory: 10, grpcCodeValue: 6 }],
    ['DUPLICATE_COMMAND', { errorCategory: 10, grpcCodeValue: 6, definiteAnswer: false }],
    ['DUPLICATE_COMMAND', { errorCategory: 10, grpcCodeValue: 6, definiteAnswer: true }],
    ['SUBMISSION_ALREADY_IN_FLIGHT', { errorCategory: 2, grpcCodeValue: 10, retryInfo: '1 second' }],
  ])('does not make an app that pays again on a definite rejection pay twice: %s %j', async (code, fields) => {
    participant = await startParticipant({ lostAnswers: 1, code, fields });
    const ledgerClient = createLedgerClient(participant.url);
    const pay = async (commandId: string, submissionId: string): Promise<unknown> =>
      executeExternalTransactionAndWait({
        ledgerClient,
        preparedTransaction: Buffer.from(commandId).toString('base64'),
        submissionId,
        partySignatures: PARTY_SIGNATURES,
      });

    // The payment commits, but its answer is lost.
    const first = await caught(pay('pay-1', 'submission-1'));
    expect(first).toBeInstanceOf(UnknownMutationOutcomeError);

    // The app sends the same signed payload again, and pays anew only when the answer proves nothing was committed.
    const second = await caught(pay('pay-1', 'submission-2'));
    if (isDefiniteCantonMutationRejection(second)) {
      await pay('pay-2', 'submission-3');
    }

    expect([...participant.paid.keys()]).toEqual(['pay-1']);
    // The refusal is still the participant's own answer, which names the submission that was accepted.
    expect(second).toBeInstanceOf(ApiError);
    expect(second).toMatchObject({
      status: 409,
      context: { code, context: { existing_submission_id: 'submission-1', completion_offset: '42' } },
    });
  });

  it("reports an unknown outcome when the SDK's own retry is the one refused", async () => {
    participant = await startParticipant({ lostAnswers: 1 });
    const client = createLedgerClient(participant.url);
    const request = (submissionId: string): InteractiveSubmissionExecuteRequest => ({
      preparedTransaction: Buffer.from('pay-1').toString('base64'),
      submissionId,
      hashingSchemeVersion: 'HASHING_SCHEME_VERSION_V2',
      partySignatures: { signatures: PARTY_SIGNATURES },
    });
    const error = await caught(
      client.interactiveSubmissionExecuteAndWait(request('submission-1'), {
        retry: {
          kind: 'derived-body',
          maxAttempts: 2,
          backoffMs: 0,
          shouldRetry: () => true,
          deriveParams: () => request('submission-2'),
        },
      })
    );

    expect(error).toBeInstanceOf(UnknownMutationOutcomeError);
    expect(error).toMatchObject({ attempts: 2, cause: { status: 409, context: { code: 'DUPLICATE_COMMAND' } } });
    expect([...participant.paid.keys()]).toEqual(['pay-1']);
  });
});
