/**
 * Retrying operations that may fail temporarily.
 *
 * Only for operations that are safe to repeat (idempotent): the caller decides
 * which errors are worth another attempt.
 */

export interface RetryOptions {
  /** Wait before each further attempt; its length is the number of retries. */
  delaysMs: readonly number[];
  /** Whether this error may be temporary. Default: every error. */
  shouldRetry?: (error: unknown) => boolean;
  /** Called before waiting for a retry (e.g. to log it). */
  onRetry?: (error: unknown, attempt: number, delayMs: number) => void;
}

/** Run `fn`; on a retryable error wait and try again, at most `delaysMs.length` more times. */
export async function retry<T>(fn: () => Promise<T>, options: RetryOptions): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const delay = options.delaysMs[attempt];
      if (delay === undefined || !(options.shouldRetry?.(err) ?? true)) throw err;
      options.onRetry?.(err, attempt + 1, delay);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
