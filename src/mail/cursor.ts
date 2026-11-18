/**
 * The incremental-sync cursor (PLAN.md §6.5): per account and folder, the
 * UIDVALIDITY and the highest UID up to which *every* mail is finished.
 *
 * It is a pure cache. A full sync never reads it and writes a fresh one; a
 * missing file makes the sync run as a full sync; a corrupt file is an error
 * (with the hint that a full sync rebuilds it). A folder without an entry, or
 * whose UIDVALIDITY changed, is read completely.
 */
import { z } from "zod";
import { CorruptFileError, readJsonFile, writeJsonFileAtomic } from "../shared/files.ts";

const folderCursorSchema = z.strictObject({ uidValidity: z.string(), lastUid: z.number().int().nonnegative() });
const cursorFileSchema = z.strictObject({
  version: z.literal(1),
  dataset: z.string(),
  updated: z.string(),
  /** account id → server folder path → cursor */
  folders: z.record(z.string(), z.record(z.string(), folderCursorSchema)),
});
export type FolderCursor = z.output<typeof folderCursorSchema>;
type CursorFile = z.output<typeof cursorFileSchema>;

export class Cursor {
  private constructor(
    readonly file: string,
    private readonly dataset: string,
    private readonly folders: CursorFile["folders"],
  ) {}

  /** An empty cursor (for a full sync, or a first run). */
  static empty(file: string, dataset: string): Cursor {
    return new Cursor(file, dataset, {});
  }

  /** The stored cursor, or undefined if there is none. Throws on a corrupt file. */
  static load(file: string, dataset: string): Cursor | undefined {
    let data: CursorFile | undefined;
    try {
      data = readJsonFile(file, cursorFileSchema);
    } catch (err) {
      if (err instanceof CorruptFileError) {
        throw new CorruptFileError(`${err.message}\nRun "mail sync --full" to rebuild it.`, { cause: err });
      }
      throw err;
    }
    if (!data) return undefined;
    if (data.dataset !== dataset) {
      throw new CorruptFileError(`${file} belongs to dataset "${data.dataset}", not "${dataset}". Run "mail sync --full" to rebuild it.`);
    }
    return new Cursor(file, dataset, data.folders);
  }

  get(account: string, folder: string): FolderCursor | undefined {
    return this.folders[account]?.[folder];
  }

  set(account: string, folder: string, cursor: FolderCursor): void {
    (this.folders[account] ??= {})[folder] = cursor;
  }

  save(): void {
    const data: CursorFile = { version: 1, dataset: this.dataset, updated: new Date().toISOString(), folders: this.folders };
    writeJsonFileAtomic(this.file, data);
  }
}

/**
 * Tracks which UIDs of one folder are finished, so the cursor only advances
 * past mails that are completely done, even with parallel workers finishing
 * out of order and with some mails failing.
 */
export class FolderProgress {
  private readonly pending: number[];
  private readonly done = new Set<number>();

  /**
   * @param base UIDs ≤ base were finished in an earlier run.
   * @param uids the UIDs this run has to process in the folder.
   */
  constructor(
    private readonly base: number,
    uids: number[],
  ) {
    this.pending = [...uids].sort((a, b) => a - b);
  }

  finish(uid: number): void {
    this.done.add(uid);
  }

  /** Highest UID such that every UID up to it is finished. */
  get safeUid(): number {
    let safe = this.base;
    for (const uid of this.pending) {
      if (!this.done.has(uid)) return safe;
      safe = uid;
    }
    return safe;
  }
}
