import { type LedgerJsonApiClient } from './index';
import { type CompletionsWsMessage } from './operations/v2/commands/subscribe-to-completions';

const COMPLETION_STREAM_RETRY_DELAY_MS = 250;

/** Arguments for {@link waitForCompletion} / {@link waitForCompletionWithMetadata}. */
export interface WaitForCompletionParams {
  /** The `submissionId` passed when submitting the command. */
  readonly submissionId: string;
  /** Party whose completions should include this submission. */
  readonly partyId: string;
  /** Ledger user id of the submission; must match the authenticated stream user. */
  readonly userId: string;
  /** Exclusive lower bound of the completions stream, typically the ledger offset from before the submission. */
  readonly beginExclusive: number;
  /** Max wait before rejecting with a timeout error (default 10 minutes). */
  readonly timeoutMs?: number;
}

/** Result of waiting for a command completion. */
export interface WaitForCompletionResult {
  readonly updateId: string;
  /** Present when the Ledger API includes `paidTrafficCost` on the completion. */
  readonly paidTrafficCost?: bigint | undefined;
}

interface CompletionDetails {
  readonly submissionId?: string | undefined;
  readonly statusCode?: number | undefined;
  readonly statusMessage?: string | undefined;
  readonly updateId?: string | undefined;
  readonly paidTrafficCost?: bigint | undefined;
}

function extractCompletion(message: CompletionsWsMessage): CompletionDetails | null {
  if (!('completionResponse' in message)) {
    return null;
  }

  const { completionResponse } = message;
  if (!('Completion' in completionResponse)) {
    return null;
  }

  const completion = completionResponse.Completion.value;
  if (typeof completion.submissionId !== 'string') {
    return null;
  }

  const paidRaw = completion.paidTrafficCost;
  let paidTrafficCost: bigint | undefined;
  if (typeof paidRaw === 'number' && Number.isSafeInteger(paidRaw)) {
    paidTrafficCost = BigInt(paidRaw);
  } else if (typeof paidRaw === 'string' && /^\d+$/.test(paidRaw)) {
    paidTrafficCost = BigInt(paidRaw);
  }

  return {
    submissionId: completion.submissionId,
    statusCode: typeof completion.status?.code === 'number' ? completion.status.code : undefined,
    statusMessage: typeof completion.status?.message === 'string' ? completion.status.message : undefined,
    updateId: typeof completion.updateId === 'string' ? completion.updateId : undefined,
    paidTrafficCost,
  };
}

async function waitForCompletionCore<T>(
  ledgerClient: LedgerJsonApiClient,
  params: WaitForCompletionParams,
  mapSuccess: (details: CompletionDetails, updateId: string) => T
): Promise<T> {
  const { submissionId, partyId, userId, beginExclusive, timeoutMs = 10 * 60 * 1000 } = params;

  return new Promise((resolve, reject) => {
    let settled = false;
    let subscription: { close: () => void } | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let subscribeAttempt = 0;

    const cleanup = (): void => {
      settled = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (subscription) {
        subscription.close();
        subscription = null;
      }
    };

    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timeout waiting for completion of submission ${submissionId}`));
    }, timeoutMs);

    const handleError = (error: unknown): void => {
      if (settled) {
        return;
      }
      clearTimeout(timer);
      cleanup();
      const err = error instanceof Error ? error : new Error(String(error));
      reject(err);
    };

    const scheduleResubscribe = (attempt: number): void => {
      if (settled || attempt !== subscribeAttempt) {
        return;
      }
      const activeSubscription = subscription;
      subscription = null;
      activeSubscription?.close();
      if (retryTimer) {
        clearTimeout(retryTimer);
      }
      retryTimer = setTimeout(() => {
        retryTimer = null;
        subscribe();
      }, COMPLETION_STREAM_RETRY_DELAY_MS);
    };

    const handleMessage = (attempt: number, message: CompletionsWsMessage): void => {
      if (attempt !== subscribeAttempt) {
        return;
      }

      const completion = extractCompletion(message);
      if (!completion) {
        return;
      }
      if (completion.submissionId !== submissionId) {
        return;
      }

      if (completion.statusCode && completion.statusCode !== 0) {
        handleError(new Error(completion.statusMessage ?? 'Transaction failed'));
        return;
      }

      const { updateId } = completion;
      if (!updateId) {
        handleError(new Error('Completion did not include updateId'));
        return;
      }

      clearTimeout(timer);
      cleanup();
      resolve(mapSuccess(completion, updateId));
    };

    const subscribe = (): void => {
      if (settled) {
        return;
      }

      const attempt = subscribeAttempt + 1;
      subscribeAttempt = attempt;

      void ledgerClient
        .subscribeToCompletions(
          {
            userId,
            parties: [partyId],
            beginExclusive,
          },
          {
            onMessage: (message) => handleMessage(attempt, message),
            onError: (error) => {
              if (attempt === subscribeAttempt) {
                handleError(error);
              }
            },
            onClose: () => scheduleResubscribe(attempt),
          }
        )
        .then((sub) => {
          if (attempt !== subscribeAttempt) {
            sub.close();
            return;
          }
          subscription = sub;
          if (settled) {
            subscription.close();
          }
        })
        .catch(handleError);
    };

    subscribe();
  });
}

/**
 * Waits until the completions WebSocket delivers the completion for `submissionId`, then returns the ledger `updateId`.
 * Prefer this over polling HTTP completions to block on one submission.
 *
 * @example
 *   ```ts
 *   const submissionId = '…'; // from your submit response
 *   await waitForCompletion(ledger, {
 *     submissionId,
 *     partyId,
 *     userId,
 *     beginExclusive,
 *   });
 *   ```;
 *
 * @throws Error if the completion reports non-zero status, omits `updateId`, the stream errors, or time runs out
 */
export async function waitForCompletion(
  ledgerClient: LedgerJsonApiClient,
  params: WaitForCompletionParams
): Promise<string> {
  return waitForCompletionCore(ledgerClient, params, (_c, updateId) => updateId);
}

/**
 * Same as {@link waitForCompletion}, but also returns `paidTrafficCost` when the Ledger API attaches it to the
 * completion.
 */
export async function waitForCompletionWithMetadata(
  ledgerClient: LedgerJsonApiClient,
  params: WaitForCompletionParams
): Promise<WaitForCompletionResult> {
  return waitForCompletionCore(ledgerClient, params, (c, updateId) =>
    c.paidTrafficCost === undefined ? { updateId } : { updateId, paidTrafficCost: c.paidTrafficCost }
  );
}
