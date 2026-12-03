import { z } from 'zod';
import type { ScanApiClient as RotatingScanApiClient } from '../../src/clients/scan-api';
import type { LedgerJsonApiClient } from '../../src/clients/ledger-json-api/LedgerJsonApiClient.generated';
import type { AllocateExternalPartyParams } from '../../src/clients/ledger-json-api/operations/v2/parties/external/allocate-external-party';
import type { ScanApiClient } from '../../src/clients/scan-api/ScanApiClient.generated';
import type { GetAcsSnapshotAtParams } from '../../src/clients/scan-api/operations/v0/scan';
import type { ValidatorApiClient } from '../../src/clients/validator-api/ValidatorApiClient.generated';
import type { ApiOperationConfig, DeepReadonly } from '../../src/core';
import { getTrafficStatus } from '../../src/utils/traffic/get-traffic-status';

declare const client: LedgerJsonApiClient;
declare const scanClient: ScanApiClient;
declare const validatorClient: ValidatorApiClient;
declare const rotatingScanClient: RotatingScanApiClient;

const signedRequest = {
  synchronizer: 'synchronizer::id',
  identityProviderId: 'default',
  onboardingTransactions: [
    {
      transaction: 'serialized-transaction',
      signatures: [
        {
          format: 'SIGNATURE_FORMAT_RAW',
          signature: 'signature',
          signedBy: 'fingerprint',
          signingAlgorithmSpec: 'SIGNING_ALGORITHM_SPEC_ED25519',
        },
      ],
    },
  ],
} satisfies AllocateExternalPartyParams;

interface NonEmptyTuplePayload {
  readonly values: readonly [string, ...string[]];
}
type ParameterizedRequestCallback = (value: string, count: number) => boolean;
const parameterizedRequestCallback: DeepReadonly<ParameterizedRequestCallback> = (value, count) =>
  value.length === count;
const validTuplePayload: DeepReadonly<NonEmptyTuplePayload> = { values: ['required'] };
const invalidTuplePayload: DeepReadonly<NonEmptyTuplePayload> = {
  // @ts-expect-error DeepReadonly must preserve non-empty tuple constraints.
  values: [],
};
validTuplePayload;
invalidTuplePayload;
void parameterizedRequestCallback('value', 5);

void client.allocateExternalParty(signedRequest, {
  retry: {
    kind: 'derived-body',
    maxAttempts: 2,
    deriveParams: ({ params }) => {
      // Generated methods expose the declared union and preserve sound narrowing through its normal discriminants.
      const [transaction] = params.onboardingTransactions;
      if (transaction && 'signatures' in transaction) {
        const signature: string = transaction.signatures[0]?.signature ?? '';
        signature;
      }
      return signedRequest;
    },
  },
});

void client.allocateExternalParty(signedRequest, {
  retry: {
    kind: 'derived-body',
    maxAttempts: 2,
    deriveParams: ({ params }) => ({
      ...params,
      // Natural shallow copies of deeply readonly retry params remain valid even when nested arrays are unchanged.
      synchronizer: 'replacement-synchronizer::id',
    }),
  },
});

const requestWithCallerOnlyMetadata = { ...signedRequest, callerOnlyMetadata: 'not-on-the-wire' };
void client.allocateExternalParty(requestWithCallerOnlyMetadata, {
  retry: {
    kind: 'exact-body',
    maxAttempts: 1,
    beforeAttempt: ({ params }) => {
      // @ts-expect-error Retry hooks expose validated declared params, not caller-only structural extensions.
      params.callerOnlyMetadata;
    },
  },
});

void client.allocateExternalParty(signedRequest, {
  retry: {
    kind: 'derived-body',
    maxAttempts: 2,
    // @ts-expect-error Derived params must satisfy the operation's declared request type.
    deriveParams: () => ({ synchronizer: 'missing-required-fields' }),
  },
});

// Generated methods for bodyless endpoints accept transport options without a synthetic request payload.
void client.getVersion({ signal: new AbortController().signal });

// Representative POST reads in every generated client accept the same typed retry/cancellation controls.
void client.completions(
  { userId: 'user', parties: ['party'], beginExclusive: 0 },
  { retry: { kind: 'exact-body', maxAttempts: 2 } }
);
void validatorClient.getTransferOfferStatus(
  { trackingId: 'tracking-id' },
  { retry: { kind: 'exact-body', maxAttempts: 2 } }
);
void scanClient.getAcsSnapshotAt(
  { body: {} as GetAcsSnapshotAtParams['body'] },
  { retry: { kind: 'exact-body', maxAttempts: 2 } }
);

// @ts-expect-error HTTP GET requests cannot be classified as mutations.
void scanClient.makeGetRequest('https://scan.example/api/scan/v0/read', {}, { requestSemantics: 'mutation' });

// @ts-expect-error POST failover must be explicitly classified as a semantic read.
void client.makePostRequest('https://ledger.example/v2/read', {}, {}, { resolveReadAttemptUrl: () => 'next' });

void client.makePostRequest(
  'https://ledger.example/v2/mutate',
  {},
  {},
  // @ts-expect-error Mutation requests cannot install a read endpoint resolver.
  { requestSemantics: 'mutation', resolveReadAttemptUrl: () => 'next' }
);

const invalidGetOperationConfig = {
  paramsSchema: z.void(),
  method: 'GET',
  buildUrl: (): string => 'https://api.example/read',
  requestSemantics: 'mutation',
  // @ts-expect-error Factory-created GET operations cannot use mutation semantics.
} satisfies ApiOperationConfig<void, unknown>;
invalidGetOperationConfig;

const invalidDeleteOperationConfig = {
  paramsSchema: z.void(),
  method: 'DELETE',
  buildUrl: (): string => 'https://api.example/mutation',
  requestSemantics: 'read',
  // @ts-expect-error Factory-created DELETE operations cannot use read semantics.
} satisfies ApiOperationConfig<void, unknown>;
invalidDeleteOperationConfig;

const invalidPatchOperationConfig = {
  paramsSchema: z.void(),
  method: 'PATCH',
  buildUrl: (): string => 'https://api.example/mutation',
  requestSemantics: 'read',
  // @ts-expect-error Factory-created PATCH operations cannot use read semantics.
} satisfies ApiOperationConfig<void, unknown>;
invalidPatchOperationConfig;

// Custom ApiOperation subclasses retain their declared params while forwarding the same typed options.
void client.getParties({}, { signal: new AbortController().signal });
void client.listParties({}, { retry: { kind: 'exact-body', maxAttempts: 2 } });

// The validator scan-proxy has no member traffic-status route (Splice through 0.11), so the validator client has no
// getMemberTrafficStatus. Traffic status comes from SV Scan (ScanApiClient.getMemberTrafficStatus) only.
// @ts-expect-error ValidatorApiClient has no getMemberTrafficStatus.
validatorClient.getMemberTrafficStatus;
// @ts-expect-error getTrafficStatus reads SV Scan only; a ValidatorApiClient is refused.
void getTrafficStatus(validatorClient, { domainId: 'domain', partyId: 'party' });
void getTrafficStatus(rotatingScanClient, { domainId: 'domain', partyId: 'party' });
