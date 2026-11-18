/**
 * IMAP layer against a local Dovecot with fake mails (test/imap-server).
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AccountConfig } from "../../src/mail/config.ts";
import { selectFolders } from "../../src/mail/folders.ts";
import { ImapSession } from "../../src/mail/imap.ts";
import { type Dovecot, seed, startDovecot } from "../imap-server/dovecot.ts";

const fixture = (name: string) => readFileSync(new URL(`../fixtures/mail/${name}`, import.meta.url));

let server: Dovecot;
let account: AccountConfig;
const uids: Record<string, number[]> = {};

beforeAll(async () => {
  server = await startDovecot([{ user: "alice", password: "secret" }]);
  account = {
    host: server.host,
    port: server.port,
    security: "none",
    username: "alice",
    auth: "password",
    exclude_folders: [],
  };
  uids["INBOX"] = await seed(server, "alice", "INBOX", [
    { raw: fixture("plain-reply.eml"), flags: ["\\Seen"] },
    { raw: fixture("html-only.eml") },
  ]);
  uids["Sent"] = await seed(server, "alice", "Sent", [{ raw: fixture("outlook.eml"), flags: ["\\Seen", "\\Answered"] }]);
  // Dovecot's separator is ".", so this creates the nested folder Archiv/2025.
  uids["Archiv"] = await seed(server, "alice", "Archiv.2025", [{ raw: fixture("no-message-id.eml") }]);
  await seed(server, "alice", "Spam", [{ raw: fixture("encrypted.eml") }]);
}, 30_000);

afterAll(async () => {
  await server?.stop();
});

async function session(): Promise<ImapSession> {
  return ImapSession.connect(account, { password: "secret" });
}

describe("ImapSession", () => {
  it("lists folders with /-separated names and special use", async () => {
    const s = await session();
    try {
      const folders = await s.listFolders();
      const byName = Object.fromEntries(folders.map((f) => [f.name, f]));
      expect(Object.keys(byName).sort()).toEqual(["Archiv/2025", "INBOX", "Sent", "Spam", "Trash"]);
      expect(byName["Archiv/2025"]?.path).toBe("Archiv.2025");
      expect(byName["Sent"]?.specialUse).toBe("\\Sent");
      const picked = selectFolders(folders, { folders: ["**"], exclude_folders: [] }, { exclude_folders: ["Spam", "Trash"] });
      expect(picked.map((f) => f.name).sort()).toEqual(["Archiv/2025", "INBOX", "Sent"]);
    } finally {
      await s.close();
    }
  });

  it("lists messages with bare Message-IDs, In-Reply-To and flags", async () => {
    const s = await session();
    try {
      const inbox = await s.listMessages("INBOX");
      expect(inbox.map((m) => m.uid)).toEqual(uids["INBOX"]);
      expect(inbox[0]).toMatchObject({ messageId: "reply-2@example.org", inReplyTo: ["question-1@example.org"], flags: ["\\Seen"] });
      expect(inbox[1]).toMatchObject({ messageId: "news-4@kaffee.example.org", inReplyTo: [], flags: [] });
      const sent = await s.listMessages("Sent");
      expect(new Set(sent[0]?.flags)).toEqual(new Set(["\\Seen", "\\Answered"]));
      const archiv = await s.listMessages("Archiv.2025");
      expect(archiv[0]?.messageId).toBeUndefined();
    } finally {
      await s.close();
    }
  });

  it("lists only messages after a given UID", async () => {
    const s = await session();
    try {
      const [first, second] = uids["INBOX"]!;
      expect((await s.listMessages("INBOX", first)).map((m) => m.uid)).toEqual([second]);
      expect(await s.listMessages("INBOX", second)).toEqual([]);
      expect(await s.listMessages("Trash")).toEqual([]);
    } finally {
      await s.close();
    }
  });

  it("fetches the raw message without marking it as read", async () => {
    const s = await session();
    try {
      const unread = uids["INBOX"]![1]!;
      const raw = await s.fetchRaw("INBOX", unread);
      const text = new TextDecoder().decode(raw);
      expect(text).toContain("Message-ID: <news-4@kaffee.example.org>");
      expect(text.replace(/\r\n/g, "\n")).toBe(fixture("html-only.eml").toString().replace(/\r\n/g, "\n"));
      const after = await s.listMessages("INBOX");
      expect(after.find((m) => m.uid === unread)?.flags).toEqual([]);
      expect(await s.fetchRaw("INBOX", 999)).toBeUndefined();
    } finally {
      await s.close();
    }
  });

  it("keeps UIDVALIDITY stable and gives moved mail a new, higher UID", async () => {
    const s = await session();
    try {
      const before = await s.openFolder("Archiv.2025");
      const maxUid = Math.max(...(await s.listMessages("Archiv.2025")).map((m) => m.uid));
      // Another client moves a mail into the folder (as the user's mail program would).
      const other = await server.client("alice");
      await other.mailboxOpen("INBOX");
      await other.messageMove(String(uids["INBOX"]![0]), "Archiv.2025", { uid: true });
      await other.logout();

      const after = await s.openFolder("Archiv.2025");
      expect(after.uidValidity).toBe(before.uidValidity);
      const fresh = await s.listMessages("Archiv.2025", maxUid);
      expect(fresh.map((m) => m.messageId)).toEqual(["reply-2@example.org"]);
      expect(fresh[0]!.uid).toBeGreaterThan(maxUid);
    } finally {
      await s.close();
    }
  });

  it("survives a dropped connection and reports it as unusable", async () => {
    const s = await session();
    expect(s.usable).toBe(true);
    // Simulates the server's idle timeout: imapflow emits 'error'/'close', which must not crash the process.
    (s as unknown as { client: { socket: { destroy(err?: Error): void } } }).client.socket.destroy(new Error("dropped"));
    await new Promise((r) => setTimeout(r, 50));
    expect(s.usable).toBe(false);
    await s.close();
  });

  it("reports a failed login without revealing the password", async () => {
    const err = (await ImapSession.connect(account, { password: "wrong-pw-xyz" }).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/IMAP login to alice@127\.0\.0\.1 failed: authentication failed/);
    expect(err.message).not.toContain("wrong-pw-xyz");
  });
});
