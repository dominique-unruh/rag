/**
 * Small local state files: atomically written JSON caches and a run lock.
 */
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { z } from "zod";

/** A state file exists but cannot be read or does not have the expected shape. */
export class CorruptFileError extends Error {
  override name = "CorruptFileError";
}

/**
 * Read and validate a JSON file. Returns undefined if the file does not exist;
 * throws {@link CorruptFileError} if it exists but is unreadable or invalid
 * (the caller decides how to recover; silently starting over could hide bugs).
 */
export function readJsonFile<S extends z.ZodType>(file: string, schema: S): z.output<S> | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new CorruptFileError(`cannot read ${file}: ${(err as Error).message}`, { cause: err });
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new CorruptFileError(`${file} is not valid JSON`, { cause: err });
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new CorruptFileError(`${file} has an unexpected structure: ${parsed.error.message}`);
  return parsed.data;
}

/**
 * Write JSON atomically: to a temp file next to the target, then rename. A
 * crash mid-write leaves the old file intact, never a truncated one.
 */
export function writeJsonFileAtomic(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, file);
}

/** Raised when another run holds the lock. */
export class LockedError extends Error {
  override name = "LockedError";
}

/**
 * Take an exclusive lock (a file containing our PID). Throws {@link LockedError}
 * if a living process holds it; a lock left by a dead process is taken over.
 * Returns the release function.
 */
export function acquireLock(file: string): () => void {
  mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, "wx");
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return () => {
        try {
          unlinkSync(file);
        } catch {
          // Already gone; nothing to release.
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const pid = Number.parseInt(readFileSync(file, "utf8"), 10);
      if (Number.isInteger(pid) && pid > 0 && processAlive(pid)) {
        throw new LockedError(`another run (pid ${pid}) is active; lock file ${file}`, { cause: err });
      }
      // Stale lock from a process that no longer exists: remove and retry once.
      unlinkSync(file);
    }
  }
  throw new LockedError(`could not take lock ${file}`);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
