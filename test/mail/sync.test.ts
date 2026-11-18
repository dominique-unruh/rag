/**
 * `mail sync` end to end against a local Dovecot (fake mail) and an in-memory
 * dataset. Each test gets a fresh server, dataset and cursor directory.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CorruptFileError } from "../../src/shared/files.ts";
import { memoryLogger } from "../../src/shared/log.ts";
import { StopController } from "../../src/shared/stop.ts";
import { type MailConfig, mailConfigSchema } from "../../src/mail/config.ts";
import { ImapSession } from "../../src/mail/imap.ts";
import { EXCERPT_HEADING } from "../../src/mail/quotes.ts";
import { SessionPool } from "../../src/mail/sessions.ts";
import { type SyncMode, type SyncOptions, type SyncReport, syncDataset } from "../../src/mail/sync.ts";
import { FakeDataset } from "../helpers/fake-dataset.ts";
import { type Dovecot, seed, startDovecot } from "../imap-server/dovecot.ts";

const fixture = (name: string) => readFileSync(new URL(`../fixtures/mail/${name}`, import.meta.url));

/** A plain mail with the given Message-ID (and optional parent). */
function mail(id: string, subject: string, body: string, inReplyTo?: string): string {
  return [
    "From: Anna Beispiel <anna@example.org>",
    "To: Bob Muster <bob@example.org>",
    `Subject: ${subject}`,
    "Date: Mon, 02 Nov 2026 10:00:00 +0100",
    `Message-ID: <${id}>`,
    ...(inReplyTo ? [`In-Reply-To: <${inReplyTo}>`] : []),
    "Content-Type: text/plain; charset=utf-8",
    "",
    body,
    "",
  ].join("\r\n");
}

let server: Dovecot;
let dataset: FakeDataset;
let cursorFile: string;
let config: MailConfig;

beforeEach(async () => {
  server = await startDovecot([
    { user: "alice", password: "a-secret" },
    { user: "bob", password: "b-secret" },
  ]);
  dataset = new FakeDataset();
  cursorFile = path.join(mkdtempSync(path.join(tmpdir(), "rag-cursor-")), "test.json");
  const account = (user: string) => ({ host: server.host, port: server.port, security: "none", username: user, exclude_folders: ["Spam", "Trash"] });
  config = mailConfigSchema.parse({
    accounts: { alice: account("alice"), bob: account("bob") },
    datasets: { test: { name: "Mail – test", sources: [{ account: "alice" }] } },
  });
}, 30_000);

afterEach(async () => {
  await server.stop();
});

async function sync(mode: SyncMode, extra: Partial<SyncOptions> & { stop?: StopController } = {}): Promise<SyncReport> {
  const passwords: Record<string, string> = { alice: "a-secret", bob: "b-secret" };
  const sessions = new SessionPool(
    (accountId) => ImapSession.connect(config.accounts[accountId]!, { password: passwords[accountId]! }),
    3,
  );
  const { stop, ...options } = extra;
  try {
    return await syncDataset(
      { datasetKey: "test", config, mode, dryRun: false, cursorFile, parallelism: 3, ...options },
      { dataset, sessions, stop: stop ?? new StopController(), log: memoryLogger() },
    );
  } finally {
    await sessions.closeAll();
  }
}

const folders = (id: string) => dataset.byMessageId(id)[0]?.meta["folder"];

describe("first run and incremental runs", () => {
  it("runs as a full sync without cursor, uploads selected folders only, then has nothing to do", async () => {
    await seed(server, "alice", "INBOX", [{ raw: fixture("plain-reply.eml"), flags: ["\\Seen"] }, { raw: fixture("html-only.eml") }]);
    await seed(server, "alice", "Archiv.2025", [{ raw: fixture("outlook.eml") }]);
    await seed(server, "alice", "Spam", [{ raw: fixture("encrypted.eml") }]);

    const first = await sync("incremental");
    expect(first.mode).toBe("full");
    expect(first.uploaded).toHaveLength(3);
    expect(dataset.docs.size).toBe(3);
    const reply = dataset.byMessageId("reply-2@example.org")[0]!;
    expect(reply.meta).toMatchObject({ kind: "mail", account: ["alice"], folder: ["alice/INBOX"], flags: ["seen"] });
    expect(reply.status).toBe("COMPLETED");
    expect(dataset.byMessageId("outlook-6@example.org")[0]?.meta["folder"]).toEqual(["alice/Archiv/2025"]);
    expect(dataset.byMessageId("enc-9@example.org")).toEqual([]);
    expect(existsSync(cursorFile)).toBe(true);

    const second = await sync("incremental");
    expect(second.mode).toBe("incremental");
    expect(second.listed).toBe(0);
    expect(second.uploaded).toEqual([]);
    expect(second.updated).toEqual([]);
  });

  it("uploads exactly the new mail on an incremental run", async () => {
    await seed(server, "alice", "INBOX", [{ raw: mail("m1@x", "Eins", "eins") }]);
    await sync("full");
    await seed(server, "alice", "INBOX", [{ raw: mail("m2@x", "Zwei", "zwei") }]);
    const r = await sync("incremental");
    expect(r.listed).toBe(1);
    expect(r.uploaded).toHaveLength(1);
    expect(dataset.byMessageId("m2@x")).toHaveLength(1);
    expect(dataset.docs.size).toBe(2);
  });

  it("dry run changes nothing and writes no cursor", async () => {
    await seed(server, "alice", "INBOX", [{ raw: mail("m1@x", "Eins", "eins") }, { raw: fixture("no-message-id.eml") }]);
    const r = await sync("full", { dryRun: true });
    expect(r.uploaded).toHaveLength(2);
    expect(dataset.docs.size).toBe(0);
    expect(existsSync(cursorFile)).toBe(false);
  });

  it("fails on a corrupt cursor with a hint, and --full rebuilds it", async () => {
    writeFileSync(cursorFile, "{ not json");
    await expect(sync("incremental")).rejects.toThrow(CorruptFileError);
    await expect(sync("incremental")).rejects.toThrow(/mail sync --full/);
    await sync("full");
    expect(JSON.parse(readFileSync(cursorFile, "utf8")).version).toBe(1);
  });
});

describe("one document per mail", () => {
  it("merges the same mail from two folders and two accounts", async () => {
    config.datasets["test"]!.sources.push({ account: "bob", folders: ["**"], exclude_folders: [] });
    await seed(server, "alice", "INBOX", [{ raw: mail("same@x", "Gleich", "gleich") }]);
    await seed(server, "alice", "Sent", [{ raw: mail("same@x", "Gleich", "gleich"), flags: ["\\Seen"] }]);
    await seed(server, "bob", "INBOX", [{ raw: mail("same@x", "Gleich", "gleich") }]);
    await sync("full");
    const docs = dataset.byMessageId("same@x");
    expect(docs).toHaveLength(1);
    expect(docs[0]!.meta["account"]).toEqual(["alice", "bob"]);
    expect(new Set(docs[0]!.meta["folder"] as string[])).toEqual(new Set(["alice/INBOX", "alice/Sent", "bob/INBOX"]));
  });

  it("recognises a mail without Message-ID on later runs (content hash)", async () => {
    await seed(server, "alice", "INBOX", [{ raw: fixture("no-message-id.eml") }]);
    await sync("full");
    await sync("full");
    expect(dataset.docs.size).toBe(1);
  });
});

describe("moves, flags and deletions", () => {
  it("incremental adds a moved mail's new folder; full replaces the folder list", async () => {
    const [uid] = await seed(server, "alice", "INBOX", [{ raw: mail("mv@x", "Umzug", "umzug") }]);
    await seed(server, "alice", "Archiv.2025", [{ raw: mail("other@x", "Anders", "anders") }]);
    await sync("full");
    const client = await server.client("alice");
    await client.mailboxOpen("INBOX");
    await client.messageMove(String(uid), "Archiv.2025", { uid: true });
    await client.logout();

    const inc = await sync("incremental");
    expect(inc.uploaded).toEqual([]);
    expect(new Set(folders("mv@x") as string[])).toEqual(new Set(["alice/INBOX", "alice/Archiv/2025"]));
    const full = await sync("full");
    expect(full.uploaded).toEqual([]);
    expect(folders("mv@x")).toEqual(["alice/Archiv/2025"]);
  });

  it("applies flag changes on a full sync only", async () => {
    const [uid] = await seed(server, "alice", "INBOX", [{ raw: mail("fl@x", "Flagge", "flagge") }]);
    await sync("full");
    const client = await server.client("alice");
    await client.mailboxOpen("INBOX");
    await client.messageFlagsAdd(String(uid), ["\\Flagged"], { uid: true });
    await client.logout();
    await sync("incremental");
    expect(dataset.byMessageId("fl@x")[0]!.meta["flags"]).toBeUndefined();
    await sync("full");
    expect(dataset.byMessageId("fl@x")[0]!.meta["flags"]).toEqual(["flagged"]);
  });

  it("deletes documents of mails gone from the server on a full sync only", async () => {
    const [uid] = await seed(server, "alice", "INBOX", [{ raw: mail("gone@x", "Weg", "weg") }, { raw: mail("stay@x", "Bleibt", "bleibt") }]);
    await sync("full");
    const client = await server.client("alice");
    await client.mailboxOpen("INBOX");
    await client.messageDelete(String(uid), { uid: true });
    await client.logout();
    await sync("incremental");
    expect(dataset.byMessageId("gone@x")).toHaveLength(1);
    const r = await sync("full");
    expect(r.deleted).toHaveLength(1);
    expect(dataset.byMessageId("gone@x")).toEqual([]);
    expect(dataset.byMessageId("stay@x")).toHaveLength(1);
  });

  it("withholds large deletions unless explicitly allowed", async () => {
    await seed(server, "alice", "INBOX", [{ raw: mail("a@x", "A", "a") }, { raw: mail("b@x", "B", "b") }, { raw: mail("c@x", "C", "c") }]);
    await sync("full");
    // A mistake in the folder rules: nothing is selected any more.
    config.datasets["test"]!.sources[0]!.exclude_folders = ["**"];
    const safety = { count: 1, share: 0 };
    const held = await sync("full", { deletionSafety: safety });
    expect(held.deletionsWithheld).toBe(3);
    expect(dataset.docs.size).toBe(3);
    const done = await sync("full", { deletionSafety: safety, allowLargeDeletion: true });
    expect(done.deleted).toHaveLength(3);
    expect(dataset.docs.size).toBe(0);
  });

  it("deletes duplicates and unrecognised documents on a full sync", async () => {
    await seed(server, "alice", "INBOX", [{ raw: mail("d@x", "D", "d") }]);
    await sync("full");
    dataset.add({ name: "dup.md", content: "", meta: { kind: "mail", message_id: "d@x" }, status: "COMPLETED" });
    dataset.add({ name: "foreign.pdf", content: "", meta: { something: "else" }, status: "COMPLETED" });
    await sync("full");
    expect(dataset.docs.size).toBe(1);
  });
});

describe("robustness", () => {
  it("repairs half-finished uploads at the start of a run", async () => {
    const orphan = dataset.add({ name: "orphan.md", content: "", meta: {}, status: "UNSTART" });
    const unparsed = dataset.add({ name: "late.md", content: "", meta: { kind: "mail", message_id: "late@x" }, status: "UNSTART" });
    await seed(server, "alice", "INBOX", [{ raw: mail("late@x", "Spät", "spät") }]);
    const r = await sync("incremental");
    expect(r.repair.deleted.map((d) => d.id)).toEqual([orphan.id]);
    expect(r.repair.parsingStarted.map((d) => d.id)).toEqual([unparsed.id]);
    expect(dataset.docs.has(orphan.id)).toBe(false);
    expect(dataset.docs.get(unparsed.id)?.status).toBe("COMPLETED");
    expect(dataset.byMessageId("late@x")).toHaveLength(1);
  });

  it("a graceful stop finishes the mail in flight, leaves nothing half-done, and the next run continues", async () => {
    await seed(server, "alice", "INBOX", [1, 2, 3, 4, 5].map((i) => ({ raw: mail(`s${i}@x`, `S${i}`, `s${i}`) })));
    const stop = new StopController();
    dataset.afterUpload = () => stop.request();
    const r = await sync("full", { stop, parallelism: 1 });
    expect(r.stopped).toBe(true);
    expect(r.uploaded).toHaveLength(1);
    expect([...dataset.docs.values()].every((d) => d.meta["message_id"] && d.status === "COMPLETED")).toBe(true);
    // A stopped full sync must not delete anything (it did not see everything).
    expect(r.deleted).toEqual([]);

    dataset.afterUpload = () => undefined;
    const rest = await sync("incremental");
    expect(rest.uploaded).toHaveLength(4);
    expect(dataset.docs.size).toBe(5);
  });

  it("does not advance the cursor past a failed mail, and retries it next time", async () => {
    await seed(server, "alice", "INBOX", [{ raw: mail("ok1@x", "Ok1", "1") }, { raw: mail("bad@x", "Kaputt", "2") }, { raw: mail("ok3@x", "Ok3", "3") }]);
    dataset.beforeUpload = (f) => {
      if (f.name.includes("Kaputt")) throw new Error("simulated upload failure");
    };
    const r = await sync("full");
    expect(r.failed).toHaveLength(1);
    expect(r.uploaded).toHaveLength(2);
    const cursor = JSON.parse(readFileSync(cursorFile, "utf8"));
    expect(cursor.folders.alice.INBOX.lastUid).toBe(1);

    dataset.beforeUpload = () => undefined;
    const retry = await sync("incremental");
    expect(retry.uploaded).toHaveLength(1);
    expect(dataset.docs.size).toBe(3);
  });

  it("removes the document again if setting its metadata fails", async () => {
    await seed(server, "alice", "INBOX", [{ raw: mail("meta@x", "Meta", "meta") }]);
    const original = dataset.setMetadata.bind(dataset);
    dataset.setMetadata = async () => {
      throw new Error("simulated metadata failure");
    };
    const r = await sync("full");
    expect(r.failed).toHaveLength(1);
    expect(dataset.docs.size).toBe(0);
    dataset.setMetadata = original;
    await sync("incremental");
    expect(dataset.byMessageId("meta@x")).toHaveLength(1);
  });

  it("respects --limit and leaves the rest for the next run", async () => {
    await seed(server, "alice", "INBOX", [1, 2, 3].map((i) => ({ raw: mail(`l${i}@x`, `L${i}`, `l${i}`) })));
    const r = await sync("full", { limit: 2, parallelism: 1 });
    expect(r.uploaded).toHaveLength(2);
    expect(r.skippedByLimit).toBe(1);
    const rest = await sync("incremental");
    expect(rest.uploaded).toHaveLength(1);
  });
});

describe("quote trimming decision", () => {
  it("trims a reply whose parent is on the server, even if the reply is processed first", async () => {
    // The reply is in Sent, the parent in the Archiv folder; neither is in RAGFlow yet.
    await seed(server, "alice", "Sent", [{ raw: mail("re@x", "Re: Frage", "ok, at 3pm\n\nOn Mon Anna wrote:\n> Can we meet at 11am or 3pm?", "q@x") }]);
    await seed(server, "alice", "Archiv.2025", [{ raw: mail("q@x", "Frage", "Can we meet at 11am or 3pm?") }]);
    await sync("full", { parallelism: 1 });
    expect(dataset.byMessageId("re@x")[0]!.content).toContain(EXCERPT_HEADING);
  });

  it("keeps the full quote if the parent is nowhere", async () => {
    await seed(server, "alice", "INBOX", [{ raw: mail("re2@x", "Re: Alt", "ok\n\nOn Mon Anna wrote:\n> Old question", "missing@x") }]);
    await sync("full");
    const content = dataset.byMessageId("re2@x")[0]!.content;
    expect(content).toContain("> Old question");
    expect(content).not.toContain(EXCERPT_HEADING);
  });
});
