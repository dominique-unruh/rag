/**
 * Run work items with a fixed number of parallel workers.
 *
 * Designed for graceful stopping (see stop.ts): once a stop is requested, no
 * new item is started, the items in flight run to completion, and the pool
 * resolves normally. A failing item is reported via `onError` and does not
 * stop the others; the work function is responsible for leaving nothing
 * half-done (or for leaving it in a state the next run repairs).
 */
import type { StopSignal } from "./stop.ts";

export interface PoolOptions<T> {
  parallelism: number;
  stop?: StopSignal;
  /** Called for each failed item; the pool continues. */
  onError?: (item: T, error: unknown) => void;
}

export interface PoolResult {
  started: number;
  succeeded: number;
  failed: number;
  /** True if a stop request left items unstarted. */
  stopped: boolean;
}

export async function runPool<T>(items: Iterable<T>, work: (item: T) => Promise<void>, options: PoolOptions<T>): Promise<PoolResult> {
  const iterator = items[Symbol.iterator]();
  const result: PoolResult = { started: 0, succeeded: 0, failed: 0, stopped: false };
  let exhausted = false;

  // Each runner takes the next item until none are left or a stop is requested.
  // The shared iterator is safe here: JavaScript runs the synchronous next()
  // calls of different runners one after another.
  const runner = async () => {
    for (;;) {
      if (options.stop?.requested) {
        if (!exhausted) result.stopped = true;
        return;
      }
      const next = iterator.next();
      if (next.done) {
        exhausted = true;
        return;
      }
      result.started++;
      try {
        await work(next.value);
        result.succeeded++;
      } catch (err) {
        result.failed++;
        options.onError?.(next.value, err);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.max(1, options.parallelism) }, runner));
  // A stop that arrived exactly when the last item was taken left nothing behind.
  if (result.stopped && iterator.next().done) result.stopped = false;
  return result;
}
