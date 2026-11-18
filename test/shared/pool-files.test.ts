import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { FolderProgress } from "../../src/mail/cursor.ts";
import { acquireLock, CorruptFileError, LockedError, readJsonFile, writeJsonFileAtomic } from "../../src/shared/files.ts";
import { runPool } from "../../src/shared/pool.ts";
import { StopController } from "../../src/shared/stop.ts";

const tmp = () => mkdtempSync(path.join(tmpdir(), "rag-files-"));

describe("runPool", () => {
  it("runs at most `parallelism` items at once and reports failures without stopping", async () => {
    let active = 0;
    let peak = 0;
    const errors: number[] = [];
    const result = await runPool(
      [1, 2, 3, 4, 5, 6],
      async (n) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
        if (n === 3) throw new Error("boom");
      },
      { parallelism: 2, onError: (n) => errors.push(n) },
    );
    expect(peak).toBe(2);
    expect(result).toEqual({ started: 6, succeeded: 5, failed: 1, stopped: false });
    expect(errors).toEqual([3]);
  });

  it("after a stop request starts nothing new but finishes the items in flight", async () => {
    const stop = new StopController();
    const finished: number[] = [];
    const result = await runPool(
      [1, 2, 3, 4, 5],
      async (n) => {
        if (n === 2) stop.request();
        await new Promise((r) => setTimeout(r, 10));
        finished.push(n);
      },
      { parallelism: 2, stop },
    );
    expect(finished.sort()).toEqual([1, 2]);
    expect(result.stopped).toBe(true);
  });
});

describe("FolderProgress", () => {
  it("advances only past contiguously finished UIDs", () => {
    const p = new FolderProgress(10, [11, 12, 15, 20]);
    expect(p.safeUid).toBe(10);
    p.finish(12);
    expect(p.safeUid).toBe(10);
    p.finish(11);
    expect(p.safeUid).toBe(12);
    p.finish(20);
    expect(p.safeUid).toBe(12);
    p.finish(15);
    expect(p.safeUid).toBe(20);
  });
});

describe("JSON state files", () => {
  const schema = z.object({ n: z.number() });

  it("round-trips, returns undefined when missing, and reports corruption", () => {
    const dir = tmp();
    const file = path.join(dir, "sub", "state.json");
    expect(readJsonFile(file, schema)).toBeUndefined();
    writeJsonFileAtomic(file, { n: 1 });
    expect(readJsonFile(file, schema)).toEqual({ n: 1 });
    writeFileSync(file, "{");
    expect(() => readJsonFile(file, schema)).toThrow(CorruptFileError);
    writeFileSync(file, '{"n": "x"}');
    expect(() => readJsonFile(file, schema)).toThrow(CorruptFileError);
  });
});

describe("acquireLock", () => {
  it("is exclusive while held, free after release, and takes over a stale lock", () => {
    const file = path.join(tmp(), "x.lock");
    const release = acquireLock(file);
    expect(() => acquireLock(file)).toThrow(LockedError);
    release();
    acquireLock(file)();
    // A lock left by a process that no longer exists.
    writeFileSync(file, "999999999");
    const again = acquireLock(file);
    again();
  });
});
