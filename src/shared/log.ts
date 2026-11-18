/**
 * Minimal logging for the commands: human-readable lines on stderr (stdout
 * stays free for command output). `verbose` lines appear only with --verbose.
 * Never pass secrets to a logger.
 *
 * Besides lines, a logger shows one transient **status line** for progress of
 * long phases. On a terminal it is redrawn in place below the other output;
 * otherwise (output redirected to a file) it is printed as a normal line at
 * most every `statusIntervalMs`, so logs stay readable.
 */
export interface Logger {
  info(message: string): void;
  verbose(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  /** Show (or with undefined: remove) the progress status line. Cheap to call often. */
  status(message: string | undefined): void;
}

/** Where console output goes; process.stderr fits. */
export interface OutputStream {
  write(text: string): unknown;
  isTTY?: boolean;
  columns?: number;
}

export interface ConsoleLoggerOptions {
  verbose?: boolean;
  /** Default: process.stderr. */
  stream?: OutputStream;
  /** Without a terminal: print the status at most this often. Default 30 s. */
  statusIntervalMs?: number;
  /** On a terminal: redraw the status at most this often. Default 250 ms. */
  redrawIntervalMs?: number;
  /** Clock, for tests. */
  now?: () => number;
}

export function consoleLogger(options: ConsoleLoggerOptions = {}): Logger {
  const stream = options.stream ?? process.stderr;
  const tty = Boolean(stream.isTTY);
  const now = options.now ?? Date.now;
  const interval = tty ? (options.redrawIntervalMs ?? 250) : (options.statusIntervalMs ?? 30_000);
  let status: string | undefined;
  let shown = false; // a status line is currently drawn (terminal only)
  let lastStatusAt = Number.NEGATIVE_INFINITY;

  const clear = () => {
    if (shown) stream.write("\r\x1b[K");
    shown = false;
  };
  const draw = () => {
    if (!tty || status === undefined) return;
    // One screen line, or the redraw would scroll.
    const width = Math.max(20, (stream.columns ?? 80) - 1);
    stream.write(`\r\x1b[K${status.length > width ? `${status.slice(0, width - 1)}…` : status}`);
    shown = true;
  };
  const line = (text: string) => {
    clear();
    stream.write(`${text}\n`);
    draw();
  };

  return {
    info: (m) => line(m),
    verbose: (m) => {
      if (options.verbose) line(m);
    },
    warn: (m) => line(`warning: ${m}`),
    error: (m) => line(`error: ${m}`),
    status: (m) => {
      status = m;
      if (m === undefined) return clear();
      const t = now();
      if (t - lastStatusAt < interval) return;
      lastStatusAt = t;
      if (tty) draw();
      else stream.write(`${m}\n`);
    },
  };
}

/** A logger that records lines (and the latest status), for tests. */
export function memoryLogger(): Logger & { lines: string[]; lastStatus: string | undefined } {
  const lines: string[] = [];
  const logger = {
    lines,
    lastStatus: undefined as string | undefined,
    info: (m: string) => void lines.push(m),
    verbose: (m: string) => void lines.push(`(v) ${m}`),
    warn: (m: string) => void lines.push(`warning: ${m}`),
    error: (m: string) => void lines.push(`error: ${m}`),
    status: (m: string | undefined) => {
      logger.lastStatus = m;
    },
  };
  return logger;
}
