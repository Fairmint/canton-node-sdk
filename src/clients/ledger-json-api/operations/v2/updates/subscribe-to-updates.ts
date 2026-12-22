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
import { cantonWebSocketApiError } from '../utils/ws-api-error';

const path = '/v2/updates' as const;

/**
 * Which events a `Transaction` carries.
 *
 * - `TRANSACTION_SHAPE_ACS_DELTA`: create and archive events, enough to maintain an accurate active contract set. Events
 *   name stakeholders as `witnessParties`.
 * - `TRANSACTION_SHAPE_LEDGER_EFFECTS`: creates and every exercise, consuming or not. Events name the cumulative
 *   informees as `witnessParties`.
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
   * Last offset to read; the subscription closes after reaching it. Omit it to stay open and stream updates as they
   * occur, until the subscription is closed or an error occurs.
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

  /** Called when the token is about to expire, shortly before the subscription closes for a refresh. */
  onTokenExpiring?: WebSocketOptions['onTokenExpiring'];

  /**
   * Called just before the WebSocket closes for a token refresh; it may return the close code and reason. The caller
   * should then clear the token and subscribe again from the last processed offset.
   */
  onTokenRefreshNeeded?: WebSocketOptions['onTokenRefreshNeeded'];
};

/**
 * Wire union for `/v2/updates` WebSocket frames: value-wrapped {@link WsUpdateSchema} or an error frame. The
 * `JsTransaction`-named wrappers belong to REST responses only.
 */
export const UpdatesWsMessageSchema = z.union([
  // Preserves top-level frame fields beyond `update`.
  z.looseObject({ update: WsUpdateSchema }),
  JsCantonErrorSchema,
  WsCantonErrorSchema,
]);

export type UpdatesWsMessage = z.infer<typeof UpdatesWsMessageSchema>;

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const issuePath = issue.path.length > 0 ? issue.path.join('.') : '(root)';
      return `${issuePath}: ${issue.message}`;
    })
    .join('; ');
}

/**
 * Subscribes to ledger updates via WebSocket. With `endInclusive` the connection closes after reaching that offset;
 * without it the connection stays open and streams updates until it is closed or an error occurs. `beginExclusive`
 * defaults to the ledger end.
 *
 * Whose events: `parties` (an empty or missing list falls back to the client's party list), or `anyParty: true` for
 * every party the participant hosts. Frames are delivered after Zod normalization; for frames exactly as received, use
 * `subscribeToRawUpdates`.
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

    let { beginExclusive } = validated;
    if (beginExclusive === undefined) {
      const ledgerEnd = await this.client.getLedgerEnd({});
      beginExclusive = ledgerEnd.offset;
    }

    const scope: PartyScope =
      validated.anyParty === true
        ? { anyParty: true }
        : {
            parties:
              validated.parties && validated.parties.length > 0 ? validated.parties : this.client.buildPartyList(),
          };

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

    // No top-level `verbose` in `GetUpdatesRequest`: the update format carries it.
    const requestMessage = {
      beginExclusive,
      endInclusive: validated.endInclusive,
      updateFormat,
    } satisfies { [Key in keyof components['schemas']['GetUpdatesRequest']]?: unknown };

    const wsClient = new WebSocketClient(this.client);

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
                throw new ApiError(
                  `Unexpected ledger updates WebSocket message: ${formatZodIssues(decoded.error)}`,
                  undefined,
                  undefined,
                  {
                    zodIssues: decoded.error.issues,
                  }
                );
              }
              // Zod output, not the raw frame: null optionals → undefined, paidTrafficCost → digit string.
              const message = decoded.data;

              // Surface Canton error frames immediately; a slow consumer callback must not delay stream failure.
              if (isErrorMessage(message)) {
                const error = cantonWebSocketApiError(message);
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
