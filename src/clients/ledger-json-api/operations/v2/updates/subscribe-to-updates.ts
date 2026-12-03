import { z } from 'zod';
import { ApiError } from '../../../../../core/errors';
import {
  WebSocketClient,
  type WebSocketOptions,
  type WebSocketSubscription,
} from '../../../../../core/ws/WebSocketClient';
import type { LedgerJsonApiClient } from '../../../LedgerJsonApiClient.generated';
import type { components } from '../../../openapi';
import {
  JsCantonErrorSchema,
  WsCantonErrorSchema,
  type JsCantonError,
  type WsCantonError,
} from '../../../schemas/api/errors';
import { WsUpdateSchema } from '../../../schemas/api/updates';
import { buildUpdateFormat } from '../utils/event-format-builder';
import { partyScopeGuard, type PartyScope } from '../utils/party-scope';

const path = '/v2/updates' as const;

/**
 * The `TransactionShape` enum defines the event shape for `Transaction`s and can have two different flavors AcsDelta
 * and LedgerEffects.
 *
 * ```protobuf
 * enum TransactionShape {
 *   TRANSACTION_SHAPE_ACS_DELTA = 1;
 *   TRANSACTION_SHAPE_LEDGER_EFFECTS = 2;
 * }
 * ```
 *
 * - AcsDelta
 *
 *   The transaction shape that is sufficient to maintain an accurate ACS view. This translates to create and archive
 *   events. The field witness_parties in events are populated as stakeholders, transaction filter will apply
 *   accordingly.
 * - LedgerEffects
 *
 *   The transaction shape that allows maintaining an ACS and also conveys detailed information about all exercises. This
 *   translates to create, consuming exercise and non-consuming exercise. The field witness_parties in events are
 *   populated as cumulative informees, transaction filter will apply accordingly.
 */
export enum TransactionShape {
  TRANSACTION_SHAPE_ACS_DELTA = 'TRANSACTION_SHAPE_ACS_DELTA',
  TRANSACTION_SHAPE_LEDGER_EFFECTS = 'TRANSACTION_SHAPE_LEDGER_EFFECTS',
}

const SubscribeToUpdatesFilterSchema = z.object({
  /** Optional template filters applied server-side. */
  templateIds: z.array(z.string()).optional(),
  /** Optional interface filters applied server-side. */
  interfaceIds: z.array(z.string()).optional(),
  /** Include interface views in InterfaceFilter results (default true). */
  includeInterfaceView: z.boolean().optional(),
  /** Include created event blobs in template and interface filter results (default false). */
  includeCreatedEventBlob: z.boolean().optional(),
  /** Beginning of the requested ledger section. Defaults to ledger end if not provided. */
  beginExclusive: z.number().optional(),
  /**
   * End of the requested ledger section (optional).
   *
   * When specified: Creates a bounded subscription that closes after reaching this offset. When omitted: Creates a
   * persistent streaming connection that remains open indefinitely, delivering real-time updates as they occur on the
   * ledger. The connection will remain active until manually closed or an error occurs.
   *
   * Use bounded subscriptions (with endInclusive) when catching up on historical data. Use unbounded subscriptions
   * (without endInclusive) for real-time streaming.
   */
  endInclusive: z.number().optional(),
  /** Include reassignments in the stream (default true). */
  includeReassignments: z.boolean().optional(),
  /** Include topology events in the stream (default false); with `anyParty`, for every party. */
  includeTopologyEvents: z.boolean().optional(),
  /** Transaction shape (default TRANSACTION_SHAPE_LEDGER_EFFECTS). */
  transactionShape: z.nativeEnum(TransactionShape).optional(),
});

/**
 * Either `parties` (optional; an empty or missing list falls back to the client's party list) or `anyParty: true`
 * (every party the participant hosts, through `filtersForAnyParty`; needs `CanReadAsAnyParty`), never both.
 */
const SubscribeToUpdatesParamsSchema = partyScopeGuard('parties').pipe(
  z.discriminatedUnion('anyParty', [
    SubscribeToUpdatesFilterSchema.extend({
      /** Optional list of parties to scope the filter. Defaults to the client's party list. */
      parties: z.array(z.string()).optional(),
      anyParty: z.undefined().optional(),
    }),
    SubscribeToUpdatesFilterSchema.extend({
      /** Read as every party the participant hosts. Needs the `CanReadAsAnyParty` right. */
      anyParty: z.literal(true),
      parties: z.undefined().optional(),
    }),
  ])
);

export type SubscribeToUpdatesParams = z.infer<typeof SubscribeToUpdatesParamsSchema> & {
  /** Optional per-message callback to consume updates as they arrive. */
  onMessage?: (message: UpdatesWsMessage) => void | Promise<void>;

  /**
   * Called when the token is about to expire and refresh is scheduled. Use this to prepare for reconnection (e.g., save
   * current processing state). The subscription will close shortly after this callback.
   */
  onTokenExpiring?: WebSocketOptions['onTokenExpiring'];

  /**
   * Called when token refresh timer fires and reconnection is needed. Return close code and reason, or void for
   * defaults. After this callback returns, the WebSocket will close. The caller should catch the close, clear the
   * token, and create a new subscription from the last processed offset.
   */
  onTokenRefreshNeeded?: WebSocketOptions['onTokenRefreshNeeded'];
};

/**
 * Runtime wire union for `/v2/updates` WebSocket frames.
 *
 * AsyncAPI-only: value-wrapped {@link WsUpdateSchema} (`Transaction` / `Reassignment` / `TopologyTransaction` /
 * `OffsetCheckpoint`). REST `JsTransaction`-named wrappers stay on REST response schemas, not this WS stream.
 */
export const UpdatesWsMessageSchema = z.union([
  // Preserve unknown top-level WS frame fields (future Ledger extensions beyond `update`).
  z.looseObject({ update: WsUpdateSchema }),
  JsCantonErrorSchema,
  WsCantonErrorSchema,
]);

export type UpdatesWsMessage = z.infer<typeof UpdatesWsMessageSchema>;

/** Format Zod issues for ApiError messages / Slack logs. */
function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const issuePath = issue.path.length > 0 ? issue.path.join('.') : '(root)';
      return `${issuePath}: ${issue.message}`;
    })
    .join('; ');
}

/**
 * Subscribes to ledger updates via WebSocket connection.
 *
 * Supports two modes of operation:
 *
 * 1. **Bounded subscription**: Specify both `beginExclusive` and `endInclusive` to fetch a specific range of historical
 *    transactions. The connection closes after reaching `endInclusive`.
 * 2. **Persistent streaming**: Specify only `beginExclusive` (or omit both) to create a long-lived WebSocket connection
 *    that streams real-time updates indefinitely. The connection remains open until manually closed via the returned
 *    subscription object or an error occurs.
 *
 * Whose events: `parties` (an empty or missing list falls back to the client's party list), or `anyParty: true` for
 * every party the participant hosts. Frames are delivered after Zod normalization; a raw archiver uses
 * `subscribeToRawUpdates`, which delivers each frame exactly as received.
 *
 * @example
 *   ```typescript
 *   // Bounded subscription (historical data)
 *   await client.subscribeToUpdates({
 *     beginExclusive: 1000,
 *     endInclusive: 2000,
 *     parties: ['party1'],
 *     onMessage: (msg) => console.log(msg)
 *   });
 *
 *   // Persistent streaming (real-time updates)
 *   await client.subscribeToUpdates({
 *     beginExclusive: 2000,
 *     // endInclusive omitted - connection stays open
 *     parties: ['party1'],
 *     onMessage: (msg) => console.log(msg)
 *   });
 *
 *   // Every party the participant hosts (needs CanReadAsAnyParty)
 *   await client.subscribeToUpdates({
 *     beginExclusive: 2000,
 *     anyParty: true,
 *     includeTopologyEvents: true,
 *     onMessage: (msg) => console.log(msg)
 *   });
 *   ```;
 */
export class SubscribeToUpdates {
  constructor(private readonly client: LedgerJsonApiClient) {}

  public async connect(params: SubscribeToUpdatesParams): Promise<void> {
    const validated = SubscribeToUpdatesParamsSchema.parse(params);

    // Determine beginExclusive (default to ledger end if not specified)
    let { beginExclusive } = validated;
    if (beginExclusive === undefined) {
      const ledgerEnd = await this.client.getLedgerEnd({});
      beginExclusive = ledgerEnd.offset;
    }

    // Whose events to read: every party (anyParty), or the given parties, defaulting to the client's party list.
    const scope: PartyScope =
      validated.anyParty === true
        ? { anyParty: true }
        : {
            parties:
              validated.parties && validated.parties.length > 0 ? validated.parties : this.client.buildPartyList(),
          };

    // Build update format: transactions, plus reassignments (default) and topology events (opt-in)
    const updateFormat = buildUpdateFormat({
      ...scope,
      ...(validated.templateIds !== undefined && { templateIds: validated.templateIds }),
      ...(validated.interfaceIds !== undefined && { interfaceIds: validated.interfaceIds }),
      ...(validated.includeInterfaceView !== undefined && { includeInterfaceView: validated.includeInterfaceView }),
      ...(validated.includeCreatedEventBlob !== undefined && {
        includeCreatedEventBlob: validated.includeCreatedEventBlob,
      }),
      ...(validated.transactionShape !== undefined && { transactionShape: validated.transactionShape }),
      ...(validated.includeReassignments !== undefined && { includeReassignments: validated.includeReassignments }),
      ...(validated.includeTopologyEvents !== undefined && { includeTopologyEvents: validated.includeTopologyEvents }),
    });

    // Build request message (Ledger API 3.7 `GetUpdatesRequest`: no top-level `verbose`, the update format carries it)
    const requestMessage = {
      beginExclusive,
      endInclusive: validated.endInclusive,
      updateFormat,
    } satisfies { [Key in keyof components['schemas']['GetUpdatesRequest']]?: unknown };

    const wsClient = new WebSocketClient(this.client);

    // Build WebSocket options for token refresh handling (only include defined properties)
    let wsOptions: WebSocketOptions | undefined;
    if (params.onTokenExpiring !== undefined || params.onTokenRefreshNeeded !== undefined) {
      wsOptions = {
        ...(params.onTokenExpiring !== undefined && { onTokenExpiring: params.onTokenExpiring }),
        ...(params.onTokenRefreshNeeded !== undefined && { onTokenRefreshNeeded: params.onTokenRefreshNeeded }),
      };
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let subscription: WebSocketSubscription | undefined;
      let closeWhenConnected = false;
      const closeSubscription = (): void => {
        if (subscription) {
          subscription.close();
        } else {
          closeWhenConnected = true;
        }
      };

      /** Convert a Canton error response to a proper Error object */
      const toError = (errorResponse: JsCantonError | WsCantonError): Error => {
        if ('cause' in errorResponse) {
          // WsCantonError
          return new ApiError(`WebSocket error [${errorResponse.code}]: ${errorResponse.cause}`);
        }
        // JsCantonError
        const codeStr = JSON.stringify(errorResponse.code);
        return new ApiError(`WebSocket error [${codeStr}]: ${errorResponse.message}`);
      };

      /** Check if a message is a Canton error response */
      const isErrorMessage = (msg: UpdatesWsMessage): msg is JsCantonError | WsCantonError =>
        'cause' in msg || ('code' in msg && 'message' in msg && !('update' in msg));

      void wsClient
        .connect<typeof requestMessage, unknown>(
          path,
          requestMessage,
          {
            onMessage: async (parsed): Promise<void> => {
              const decoded = UpdatesWsMessageSchema.safeParse(parsed);
              if (!decoded.success) {
                // Include Zod issue details so Slack/logs can diagnose the next wire-shape mismatch.
                throw new ApiError(
                  `Unexpected ledger updates WebSocket message: ${formatZodIssues(decoded.error)}`,
                  undefined,
                  undefined,
                  {
                    zodIssues: decoded.error.issues,
                  }
                );
              }
              // Deliver normalized Zod output (not the raw wire frame): null optionals → undefined,
              // paidTrafficCost coerced to digit string, while `z.looseObject` preserves unknown Ledger fields.
              const message = decoded.data;

              // Surface Canton error frames immediately; a slow consumer callback must not delay stream failure.
              if (isErrorMessage(message)) {
                const error = toError(message);
                if (!settled) {
                  settled = true;
                  reject(error);
                }
                closeSubscription();

                if (typeof params.onMessage === 'function') {
                  await params.onMessage(message);
                }
                throw error;
              }

              // Call user's onMessage callback if provided
              if (typeof params.onMessage === 'function') {
                await params.onMessage(message);
              }
            },
            onError: (err) => {
              if (!settled) {
                settled = true;
                reject(err instanceof Error ? err : new Error(String(err)));
              }
            },
            onClose: () => {
              if (!settled) {
                settled = true;
                resolve();
              }
            },
          },
          wsOptions
        )
        .then((connected) => {
          subscription = connected;
          if (closeWhenConnected) {
            connected.close();
          }
        })
        .catch((err: unknown) => {
          if (!settled) {
            settled = true;
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
    });
  }
}
