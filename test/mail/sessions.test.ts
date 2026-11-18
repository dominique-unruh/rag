import { describe, expect, it } from "vitest";
import type { ImapSession } from "../../src/mail/imap.ts";
import { SessionPool } from "../../src/mail/sessions.ts";

/** Stand-in sessions: only `usable` and `close` matter to the pool. */
function fakeFactory() {
  const opened: { id: number; usable: boolean; closed: boolean }[] = [];
  const open = async () => {
    const s = { id: opened.length, usable: true, closed: false, close: async () => void (s.closed = true) };
    opened.push(s);
    return s as unknown as ImapSession;
  };
  return { opened, open };
}

describe("SessionPool", () => {
  it("reuses a live session", async () => {
    const { opened, open } = fakeFactory();
    const pool = new SessionPool(open, 1);
    await pool.with("a", async () => undefined);
    await pool.with("a", async () => undefined);
    expect(opened).toHaveLength(1);
  });

  it("replaces a session that died while idle", async () => {
    const { opened, open } = fakeFactory();
    const pool = new SessionPool(open, 1);
    await pool.with("a", async () => undefined);
    opened[0]!.usable = false; // e.g. the server's idle timeout
    const used = await pool.with("a", async (s) => (s as unknown as { id: number }).id);
    expect(used).toBe(1);
    expect(opened[0]!.closed).toBe(true);
  });

  it("hands a waiting worker a fresh session when the one it waited for broke", async () => {
    const { opened, open } = fakeFactory();
    const pool = new SessionPool(open, 1);
    let release!: () => void;
    const first = pool.with("a", async () => {
      await new Promise<void>((r) => (release = r));
      opened[0]!.usable = false; // broke during the command
    });
    await new Promise((r) => setTimeout(r, 0));
    const second = pool.with("a", async (s) => (s as unknown as { id: number }).id);
    release();
    await first;
    expect(await second).toBe(1);
  });
});
