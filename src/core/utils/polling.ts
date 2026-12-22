import { OperationError, OperationErrorCode } from '../errors';

export interface WaitForConditionOptions {
  /** Maximum time to wait in milliseconds (default: 30000). */
  readonly timeout?: number;
  /** Interval between checks in milliseconds (default: 1000). */
  readonly interval?: number;
  readonly timeoutMessage?: string;
}

/**
 * Polls `check` until it returns a value or times out. `null` and `undefined` mean "not yet"; any other value,
 * including `0`, `false` or `""`, is returned immediately.
 *
 * @example
 *   const contract = await waitForCondition(() => client.getContract(id), {
 *     timeout: 30_000,
 *     timeoutMessage: 'Contract not found',
 *   });
 *
 * @throws {@link OperationError} If the timeout is reached.
 */
export async function waitForCondition<T>(
  check: () => Promise<T | null | undefined>,
  options: WaitForConditionOptions = {}
): Promise<T> {
  const { timeout = 30000, interval = 1000, timeoutMessage = 'Timeout waiting for condition' } = options;

  const startTime = Date.now();

  while (Date.now() - startTime < timeout) {
    const result = await check();
    if (result !== null && result !== undefined) {
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }

  throw new OperationError(timeoutMessage, OperationErrorCode.TRANSACTION_FAILED, { timeoutMs: timeout });
}
