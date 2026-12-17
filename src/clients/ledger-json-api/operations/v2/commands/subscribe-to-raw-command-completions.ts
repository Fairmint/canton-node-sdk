import { z } from 'zod';
import { ValidationError } from '../../../../../core/errors';
import { type WebSocketOptions } from '../../../../../core/ws/WebSocketClient';
import type { LedgerJsonApiClient } from '../../../LedgerJsonApiClient.generated';
import { openRawFrameStream, type RawStreamSubscription } from '../utils/raw-frame-stream';
import { type RawCompletionFrame, type RawCompletionKind } from './subscribe-to-raw-completions';

const path = '/v2/commands/command-completions' as const;

/** Completions and checkpoints carry `value.offset`; `Empty` does not. */
const OFFSET_KINDS: readonly RawCompletionKind[] = ['Completion', 'OffsetCheckpoint'];

const SubscribeToRawCommandCompletionsParamsSchema = z.object({
  parties: z.array(z.string().min(1, 'each party must be a non-empty string')),
  beginExclusive: z.number().int().min(0),
  idleTimeoutMs: z.number().min(0).optional(),
});

export interface SubscribeToRawCommandCompletionsParams {
  /**
   * Parties to read for. Empty reads every party's completions, of every user, with `actAs` untrimmed; that needs
   * `CanReadAsAnyParty`. A non-empty list keeps only completions whose `actAs` meets it, with `actAs` trimmed to it,
   * and is bounded by the participant's request size limits (Canton 3.8: 1000 parties by default).
   */
  readonly parties: readonly string[];
  /** Read completions after this offset. Pass the subscription's `lastOffset` to resume. */
  readonly beginExclusive: number;
  /**
   * Called for each frame, one at a time, in the order received; the next frame waits until the returned promise
   * resolves. Throwing ends the stream: `done` rejects with that error and `lastOffset` stays at the frame before.
   */
  readonly onFrame: (frame: RawCompletionFrame) => void | Promise<void>;
  /** End the stream with an error when no frame arrives for this many milliseconds (default `0`, never). */
  readonly idleTimeoutMs?: number;
  /** Called when the access token is about to expire, before the stream ends with reason `token-refresh`. */
  readonly onTokenExpiring?: WebSocketOptions['onTokenExpiring'];
  /** Called just before the stream closes for a token refresh; it may return the close code and reason. */
  readonly onTokenRefreshNeeded?: WebSocketOptions['onTokenRefreshNeeded'];
}

/**
 * Streams `/v2/commands/command-completions` (`GetCompletions`, Canton 3.5.7+) frames exactly as the participant sends
 * them, like `subscribeToRawCompletions` but with no user filter: completions of every user, each naming its `userId`.
 *
 * With no `parties`, the participant applies no party filter at all, so its database pages hold every completion in
 * their offset range and none is skipped. `subscribeToRawCompletions` filters by party only after paging a user's
 * completions, so a page whose completions all miss its parties ends the stream early. Prefer this endpoint, with no
 * parties, for reading every completion. Ordering, back-pressure, `lastOffset`, token refresh and how `done` settles
 * are those of `subscribeToRawUpdates`.
 *
 * @example
 *   ```typescript
 *   const stream = client.subscribeToRawCommandCompletions({
 *     parties: [],
 *     beginExclusive: cursor,
 *     onFrame: async (frame) => storeCompletion(frame.kind, frame.offset, frame.json),
 *   });
 *   await stream.done;
 *   ```;
 */
export class SubscribeToRawCommandCompletions {
  constructor(private readonly client: LedgerJsonApiClient) {}

  public connect(params: SubscribeToRawCommandCompletionsParams): RawStreamSubscription {
    const validated = SubscribeToRawCommandCompletionsParamsSchema.safeParse(params);
    if (!validated.success) {
      throw new ValidationError(
        `Parameter validation failed: ${validated.error.issues.map((e) => `${e.path.join('.')}: ${e.message}`).join(', ')}`
      );
    }
    const { parties, beginExclusive, idleTimeoutMs } = validated.data;

    return openRawFrameStream<RawCompletionKind>({
      client: this.client,
      name: 'command completions',
      path,
      request: { parties, beginExclusive },
      beginExclusive,
      dataKey: 'completionResponse',
      offsetKinds: OFFSET_KINDS,
      onFrame: params.onFrame,
      idleTimeoutMs,
      onTokenExpiring: params.onTokenExpiring,
      onTokenRefreshNeeded: params.onTokenRefreshNeeded,
    });
  }
}
