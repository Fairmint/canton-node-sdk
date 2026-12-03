import { type ScanApiClient } from '../../clients/scan-api';
import { type TrafficStatus } from './types';

/** Options for retrieving traffic status. */
export interface GetTrafficStatusOptions {
  /** Domain/synchronizer ID. */
  readonly domainId: string;
  /** Party ID to look up. Resolved to its hosting participant through Scan. */
  readonly partyId: string;
  /** Member/participant ID (`PAR::...`). If not provided, resolved from partyId. */
  readonly memberId?: string;
}

/**
 * Gets the current traffic status of a party's participant from an SV Scan.
 *
 * Calls `GET /v0/domains/{domainId}/members/{memberId}/traffic-status` on the Scan API. The route exists on every SV
 * Scan, but DevNet and MainNet SVs answer `403` "RBAC: access denied" unless the caller's IP is allowlisted by that SV,
 * so this only works from an allowlisted host.
 *
 * There is no other HTTP source in this SDK: the validator scan-proxy has no member traffic-status route (Splice
 * through 0.11), so a validator cannot answer this. The other source is the participant Admin API
 * `TrafficControlService` over gRPC on your own participant, which this SDK does not wrap.
 *
 * @example
 *   ```typescript
 *   const runtime = new CantonRuntime({ network: 'mainnet' });
 *   const scanClient = new ScanApiClient(runtime);
 *
 *   const status = await getTrafficStatus(scanClient, {
 *   domainId: 'global-domain::1220...',
 *   partyId: 'party-id::1220...',
 *   });
 *   console.log(`Consumed: ${status.consumed}, Purchased: ${status.purchased}`);
 *   ```;
 */
export async function getTrafficStatus(
  client: ScanApiClient,
  options: GetTrafficStatusOptions
): Promise<TrafficStatus> {
  const { domainId, partyId } = options;

  if (!domainId || !partyId) {
    throw new Error('ScanApiClient requires both domainId and partyId');
  }

  // First resolve partyId to participantId
  const participantLookup = await client.getPartyToParticipant({ domainId, partyId });
  const memberId = options.memberId ?? participantLookup.participant_id;

  const response = await client.getMemberTrafficStatus({ domainId, memberId });

  return {
    consumed: response.traffic_status.actual.total_consumed,
    limit: response.traffic_status.actual.total_limit,
    purchased: response.traffic_status.target.total_purchased,
  };
}
