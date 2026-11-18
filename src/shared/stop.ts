/**
 * Graceful stopping for long-running commands.
 *
 * Long runs (syncing thousands of mails) must be interruptible without leaving
 * half-done work on the server. The contract:
 *   - The first Ctrl-C (SIGINT) only *requests* a stop. Work loops check
 *     {@link StopSignal.requested} before starting the next unit (e.g. the next
 *     mail), finish the units already in flight, and then end normally.
 *   - A second Ctrl-C exits immediately (exit code 130). Whatever was in flight
 *     is left as it is; commands are designed to repair such leftovers on the
 *     next run.
 *
 * Work code depends only on {@link StopSignal}, never on process signals, so it
 * can be driven by tests or by other triggers (e.g. a time limit).
 */

/** Read-only view of a stop request, passed into work loops. */
export interface StopSignal {
  /** True once a stop was requested; start no new units of work after this. */
  readonly requested: boolean;
  /** Resolves when a stop is requested (for code that waits on other events). */
  readonly whenRequested: Promise<void>;
}

/** A stop signal that can be triggered programmatically. */
export class StopController implements StopSignal {
  private flag = false;
  private resolveRequested!: () => void;
  readonly whenRequested = new Promise<void>((resolve) => {
    this.resolveRequested = resolve;
  });

  get requested(): boolean {
    return this.flag;
  }

  /** Request a stop. Idempotent. */
  request(): void {
    if (this.flag) return;
    this.flag = true;
    this.resolveRequested();
  }
}

export interface InterruptOptions {
  /** Where the user-facing notices go; defaults to stderr. */
  write?: (message: string) => void;
  /** SIGINTs this soon after the first one count as the same key press. Default 1 s. */
  repeatWindowMs?: number;
  /** Clock, for tests. */
  now?: () => number;
}

/**
 * Install the two-stage Ctrl-C handling described above and return the signal.
 * Call the returned `dispose` when the long-running part is over, so a later
 * Ctrl-C behaves normally again.
 *
 * One Ctrl-C can arrive as several SIGINTs: the terminal signals the whole
 * process group, and wrappers such as `npm run` and `tsx` relay the signal to
 * their child as well. So signals right after the first one are ignored.
 */
export function installInterruptHandler(options: InterruptOptions = {}): { signal: StopSignal; dispose: () => void } {
  const write = options.write ?? ((m: string) => process.stderr.write(m));
  const now = options.now ?? Date.now;
  const window = options.repeatWindowMs ?? 1000;
  const controller = new StopController();
  let firstAt = 0;
  const onSigint = () => {
    if (!controller.requested) {
      firstAt = now();
      controller.request();
      write("\nStopping after the items in progress are finished. Press Ctrl-C again to abort immediately.\n");
    } else if (now() - firstAt < window) {
      // The same key press, relayed by a parent process.
    } else {
      write("\nAborted. The next run repairs anything left half-done.\n");
      process.exit(130);
    }
  };
  process.on("SIGINT", onSigint);
  return { signal: controller, dispose: () => process.off("SIGINT", onSigint) };
}
