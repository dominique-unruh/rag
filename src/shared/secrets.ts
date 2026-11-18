/**
 * Credential resolution shared by all commands.
 *
 * A secret is described in the config by a {@link SecretRef} and resolved, in
 * order, from:
 *   1. the desktop keyring (service `rag`, the given key),
 *   2. a file (first line), if the reference names one,
 *   3. an interactive hidden prompt — only on a terminal — whose answer is
 *      stored in the keyring so the user is asked only once.
 *
 * Keyring entry names are the ones the earlier tool used (service `rag`,
 * IMAP keys `imap:<host>:<user>`), so passwords stored back then keep working.
 * Secret values are never logged or included in error messages.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

/** Config syntax for a secret: a keyring key (with optional file fallback) or a file. */
export const secretRefSchema = z.union([
  z.strictObject({ keyring: z.string().min(1), file: z.string().min(1).optional() }),
  z.strictObject({ file: z.string().min(1) }),
]);
export type SecretRef = z.output<typeof secretRefSchema>;

/** Raised when no source yields the secret. Names the secret, never its value. */
export class SecretNotFoundError extends Error {
  override name = "SecretNotFoundError";
}

/** Minimal keyring interface, so tests can substitute an in-memory store. */
export interface KeyringBackend {
  get(service: string, key: string): string | null;
  set(service: string, key: string, value: string): void;
}

/** Interactive input, so tests can substitute scripted answers. */
export interface Prompter {
  /** Ask for a secret without echoing it. */
  askSecret(question: string): Promise<string>;
  /** Ask a yes/no question; `defaultYes` is used for an empty answer. */
  confirm(question: string, defaultYes: boolean): Promise<boolean>;
}

/** Keyring service name under which all of this project's secrets live. */
export const KEYRING_SERVICE = "rag";

export interface SecretsOptions {
  /** Keyring service; defaults to {@link KEYRING_SERVICE}. */
  service?: string;
  /**
   * Whether prompting is allowed. Defaults to "stdin is a terminal", so batch
   * runs fail with a clear error instead of hanging on input.
   */
  interactive?: boolean;
  /** Ask, for every keyring hit, whether to keep or replace the stored secret. */
  reauth?: boolean;
  /** Directory that relative `file:` paths are resolved against (the config dir). */
  baseDir?: string;
  keyring?: KeyringBackend;
  prompter?: Prompter;
}

export class Secrets {
  private readonly service: string;
  private readonly interactive: boolean;
  private readonly reauth: boolean;
  private readonly baseDir: string;
  private readonly keyringOverride: KeyringBackend | undefined;
  private keyringLoaded: KeyringBackend | undefined;
  private readonly prompter: Prompter;

  constructor(options: SecretsOptions = {}) {
    this.service = options.service ?? KEYRING_SERVICE;
    this.interactive = options.interactive ?? Boolean(process.stdin.isTTY);
    this.reauth = options.reauth ?? false;
    this.baseDir = options.baseDir ?? process.cwd();
    this.keyringOverride = options.keyring;
    this.prompter = options.prompter ?? terminalPrompter;
  }

  /** Whether interactive prompts (passwords, OAuth logins) may be used. */
  get canPrompt(): boolean {
    return this.interactive;
  }

  /**
   * Resolve `ref`. `label` is a human description used in prompts and errors
   * (e.g. "IMAP password for bob at imap.example.org").
   */
  async get(ref: SecretRef, label: string): Promise<string> {
    if ("keyring" in ref) {
      const stored = (await this.keyring()).get(this.service, ref.keyring);
      if (stored) {
        if (this.reauth && this.interactive) {
          const keep = await this.prompter.confirm(`Use stored secret for ${label}?`, true);
          if (!keep) return this.askAndStore(ref.keyring, label);
        }
        return stored;
      }
    }
    if (ref.file !== undefined) {
      const fromFile = this.readSecretFile(ref.file);
      if (fromFile !== undefined) return fromFile;
    }
    if ("keyring" in ref && this.interactive) {
      return this.askAndStore(ref.keyring, label);
    }
    throw new SecretNotFoundError(
      `no secret found for ${label} (tried ${describe(ref)}${this.interactive ? "" : "; prompting disabled because stdin is not a terminal"})`,
    );
  }

  /**
   * Whether to use a stored credential that is not resolved through {@link get}
   * (e.g. an OAuth login): with `--reauth` on a terminal the user is asked,
   * otherwise it is always kept.
   */
  async keepStored(label: string): Promise<boolean> {
    if (!this.reauth || !this.interactive) return true;
    return this.prompter.confirm(`Use stored ${label}?`, true);
  }

  /** Store a secret in the keyring (e.g. a rotated OAuth refresh token). */
  async store(key: string, value: string): Promise<void> {
    (await this.keyring()).set(this.service, key, value);
  }

  /** Look up a keyring entry without falling back to files or prompts. */
  async lookup(key: string): Promise<string | null> {
    return (await this.keyring()).get(this.service, key);
  }

  private async askAndStore(key: string, label: string): Promise<string> {
    const value = await this.prompter.askSecret(`${label}: `);
    if (!value) throw new SecretNotFoundError(`no secret entered for ${label}`);
    (await this.keyring()).set(this.service, key, value);
    return value;
  }

  /** First line of the file, or undefined if the file does not exist. */
  private readSecretFile(file: string): string | undefined {
    const location = path.resolve(this.baseDir, file);
    let text: string;
    try {
      text = readFileSync(location, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
    const first = text.split(/\r?\n/, 1)[0]?.trim();
    return first ? first : undefined;
  }

  /**
   * The keyring backend, loaded lazily: the native module is only needed when
   * a keyring entry is actually consulted (tests and file-only setups skip it).
   */
  private async keyring(): Promise<KeyringBackend> {
    if (this.keyringOverride) return this.keyringOverride;
    this.keyringLoaded ??= await systemKeyring();
    return this.keyringLoaded;
  }
}

function describe(ref: SecretRef): string {
  const parts: string[] = [];
  if ("keyring" in ref) parts.push(`keyring entry "${ref.keyring}"`);
  if (ref.file !== undefined) parts.push(`file ${ref.file}`);
  return parts.join(", ");
}

/** The OS keyring (Secret Service on Linux) via @napi-rs/keyring. */
async function systemKeyring(): Promise<KeyringBackend> {
  const { Entry } = await import("@napi-rs/keyring");
  // The native errors ("Couldn't access platform storage") do not say which entry or why.
  const explain = (key: string, err: unknown) =>
    new Error(`desktop keyring not usable for entry "${key}" (is a Secret Service such as GNOME Keyring or KWallet running and unlocked?): ${(err as Error).message}`);
  return {
    get: (service, key) => {
      try {
        return new Entry(service, key).getPassword() ?? null;
      } catch (err) {
        throw explain(key, err);
      }
    },
    set: (service, key, value) => {
      try {
        new Entry(service, key).setPassword(value);
      } catch (err) {
        throw explain(key, err);
      }
    },
  };
}

/**
 * Prompter reading from the controlling terminal. Secrets are read with echo
 * off (raw mode); Ctrl-C aborts.
 */
export const terminalPrompter: Prompter = {
  askSecret(question) {
    return new Promise((resolve, reject) => {
      const stdin = process.stdin;
      process.stderr.write(question);
      stdin.setRawMode(true);
      stdin.resume();
      stdin.setEncoding("utf8");
      let value = "";
      const finish = (err?: Error) => {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.off("data", onData);
        process.stderr.write("\n");
        if (err) reject(err);
        else resolve(value);
      };
      const onData = (chunk: string) => {
        for (const ch of chunk) {
          if (ch === "\r" || ch === "\n") return finish();
          if (ch === "\u0003") return finish(new Error("aborted by user"));
          if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
          else value += ch;
        }
      };
      stdin.on("data", onData);
    });
  },
  async confirm(question, defaultYes) {
    const { createInterface } = await import("node:readline/promises");
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      const answer = (await rl.question(`${question} [${defaultYes ? "Y/n" : "y/N"}] `)).trim().toLowerCase();
      if (answer === "") return defaultYes;
      return answer === "y" || answer === "yes";
    } finally {
      rl.close();
    }
  },
};
