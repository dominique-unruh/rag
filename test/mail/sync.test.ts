/**
 * `mail sync` end to end against a local Dovecot (fake mail) and an in-memory
 * dataset. Each test gets a fresh server, dataset and cursor directory.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CorruptFileError } from "../../src/shared/files.ts";
import { type Logger, memoryLogger } from "../../src/shared/log.ts";
import { StopController } from "../../src/shared/stop.ts";
import { type MailConfig, mailConfigSchema } from "../../src/mail/config.ts";
import { ImapSession } from "../../src/mail/imap.ts";
import { EXCERPT_HEADING } from "../../src/mail/quotes.ts";
import { SessionPool } from "../../src/mail/sessions.ts";
import { type SyncMode, type SyncOptions, type SyncReport, syncDataset } from "../../src/mail/sync.ts";
import { zipSync } from "fflate";
import { RagflowError } from "../../src/shared/ragflow/index.ts";
import { mailWithAttachments, noise } from "../helpers/build-mail.ts";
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

async function sync(mode: SyncMode, extra: Partial<SyncOptions> & { stop?: StopController; log?: Logger } = {}): Promise<SyncReport> {
  const passwords: Record<string, string> = { alice: "a-secret", bob: "b-secret" };
  const sessions = new SessionPool(
    (accountId) => ImapSession.connect(config.accounts[accountId]!, { password: passwords[accountId]! }),
    3,
  );
  const { stop, log, ...options } = extra;
  try {
    return await syncDataset(
      { datasetKey: "test", config, mode, dryRun: false, cursorFile, parallelism: 3, retryDelaysMs: [1, 1], ...options },
      { dataset, sessions, stop: stop ?? new StopController(), log: log ?? memoryLogger() },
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

  it("defers a location update while RAGFlow is still parsing the document; the next run applies it", async () => {
    await seed(server, "alice", "INBOX", [{ raw: mail("busy@x", "Beschäftigt", "beschäftigt") }]);
    await sync("full");
    await seed(server, "alice", "Archiv.2025", [{ raw: mail("busy@x", "Beschäftigt", "beschäftigt") }]);
    dataset.beforeSetMetadata = () => {
      throw new RagflowError(
        'document is currently "SCHEDULED" and cannot be modified; stop parsing or wait for it to finish before updating its configuration',
        "PATCH /datasets/x/documents/y",
        200,
        102,
      );
    };
    const busy = await sync("incremental");
    expect(busy.deferred).toHaveLength(1);
    expect(busy.failed).toEqual([]);
    expect(folders("busy@x")).toEqual(["alice/INBOX"]);

    dataset.beforeSetMetadata = () => undefined; // parsed meanwhile
    const next = await sync("incremental");
    expect(next.deferred).toEqual([]);
    expect(new Set(folders("busy@x") as string[])).toEqual(new Set(["alice/INBOX", "alice/Archiv/2025"]));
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

  it("does not trust RAGFlow's 'without metadata' filter (it misreports big datasets)", async () => {
    await seed(server, "alice", "INBOX", [1, 2, 3].map((i) => ({ raw: mail(`k${i}@x`, `K${i}`, `k${i}`) })));
    await sync("incremental");
    const orphan = dataset.add({ name: "orphan.md", content: "", meta: {}, status: "UNSTART" });
    dataset.metadataFilterCap = 1; // the filter now also returns 2 documents that do have metadata
    const r = await sync("incremental");
    expect(r.repair.deleted.map((d) => d.id)).toEqual([orphan.id]);
    expect(r.repair.withheld).toBe(0);
    for (const i of [1, 2, 3]) expect(dataset.byMessageId(`k${i}@x`)).toHaveLength(1);
  });

  it("walks the dataset once per run: repair and comparison share one listing", async () => {
    await seed(server, "alice", "INBOX", [1, 2].map((i) => ({ raw: mail(`w${i}@x`, `W${i}`, `w${i}`) })));
    await sync("incremental");
    dataset.add({ name: "orphan.md", content: "", meta: {}, status: "UNSTART" });
    const walks: unknown[] = [];
    const realDocuments = dataset.documents.bind(dataset);
    dataset.documents = (options = {}) => {
      walks.push(options);
      return realDocuments(options);
    };
    // The fake counts by listing; the real count is a single request, so it is no walk.
    dataset.countDocuments = async () => dataset.docs.size;
    const r = await sync("full");
    // One unfiltered walk (filtered listings would mean a second walk on a big dataset).
    expect(walks).toEqual([{}]);
    // The orphan is deleted by the repair, and not counted again by the full sync's deletion step.
    expect(r.repair.deleted).toHaveLength(1);
    expect(r.deleted).toHaveLength(0);
  });


  it("a failing repair does not stop the sync", async () => {
    dataset.add({ name: "orphan.md", content: "", meta: {}, status: "UNSTART" });
    let calls = 0;
    dataset.beforeDelete = () => {
      // Only the repair's delete fails (the full sync's cleanup later succeeds).
      if (calls++ === 0) throw new Error("request failed: The operation was aborted due to timeout");
    };
    await seed(server, "alice", "INBOX", [{ raw: mail("r@x", "R", "r") }]);
    const r = await sync("incremental");
    expect(r.repair.errors).toEqual([expect.stringContaining("aborted due to timeout")]);
    expect(r.repair.deleted).toEqual([]);
    expect(dataset.byMessageId("r@x")).toHaveLength(1);
  });

  it("does not delete many documents without metadata: that is no leftover of an aborted run", async () => {
    for (let i = 0; i < 3; i++) dataset.add({ name: `bare${i}.md`, content: "", meta: {}, status: "COMPLETED" });
    const r = await sync("incremental", { deletionSafety: { count: 2, share: 0 } });
    expect(r.repair.withheld).toBe(3);
    expect(dataset.docs.size).toBe(3);
    const forced = await sync("incremental", { deletionSafety: { count: 2, share: 0 }, allowLargeDeletion: true });
    expect(forced.repair.deleted).toHaveLength(3);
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

  it("retries temporary metadata failures", async () => {
    await seed(server, "alice", "INBOX", [{ raw: mail("flaky@x", "Flaky", "flaky") }]);
    let failures = 2;
    dataset.beforeSetMetadata = () => {
      if (failures-- > 0) throw new RagflowError("index already exists", "PATCH /x", 200, 100);
    };
    const r = await sync("full");
    expect(r.failed).toEqual([]);
    expect(dataset.byMessageId("flaky@x")).toHaveLength(1);
  });

  it("keeps a document whose parsing could not be started; the next run starts it", async () => {
    await seed(server, "alice", "INBOX", [{ raw: mail("parse@x", "Parse", "parse") }]);
    dataset.beforeStartParsing = () => {
      throw new RagflowError("no shard available", "POST /x/chunks", 200, 100);
    };
    const r = await sync("full");
    expect(r.failed).toEqual([]);
    expect(r.uploaded).toHaveLength(1);
    expect(dataset.byMessageId("parse@x")[0]!.status).toBe("UNSTART");
    dataset.beforeStartParsing = () => undefined;
    const next = await sync("incremental");
    expect(next.repair.parsingStarted).toHaveLength(1);
    expect(dataset.byMessageId("parse@x")[0]!.status).toBe("COMPLETED");
  });

  it("saves the cursor during the run, so a hard abort loses little", async () => {
    const uids = await seed(server, "alice", "INBOX", ["m1", "m2", "m3", "m4"].map((id) => ({ raw: mail(`${id}@x`, id, id) })));
    let seenDuringRun: unknown;
    dataset.afterUpload = (doc) => {
      if (/\bm3\b/.test(doc.name)) seenDuringRun = JSON.parse(readFileSync(cursorFile, "utf8"));
    };
    await sync("full", { parallelism: 1, cursorSaveIntervalMs: 0 });
    expect(seenDuringRun).toMatchObject({ folders: { alice: { INBOX: { lastUid: uids[1] } } } });
  });

  it("a stop while listing ends the run at once, changing nothing", async () => {
    await seed(server, "alice", "INBOX", [{ raw: mail("s1@x", "s1", "s1") }]);
    const stop = new StopController();
    stop.request();
    const r = await sync("full", { stop });
    expect(r.stopped).toBe(true);
    expect(dataset.docs.size).toBe(0);
    expect(existsSync(cursorFile)).toBe(false);
  });

  it("reports progress on the status line and clears it at the end", async () => {
    await seed(server, "alice", "INBOX", [{ raw: mail("p1@x", "p1", "p1") }, { raw: mail("p2@x", "p2", "p2") }]);
    const statuses: (string | undefined)[] = [];
    const log = memoryLogger();
    const recording: Logger = { ...log, status: (m) => void statuses.push(m) };
    await sync("full", { log: recording });
    expect(log.lines.join("\n")).toMatch(/2 new mails, 0 already indexed/);
    expect(statuses).toContain("[test] 2 of 2 new mails · 0 attachments");
    expect(statuses.at(-1)).toBeUndefined();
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

describe("attachments", () => {
  const withAttachments = () =>
    mailWithAttachments("att@x", "Mit Anhängen", "Siehe Anhang.", [
      { filename: "bericht.pdf", contentType: "application/pdf", data: "%PDF-1.4 fake" },
      { filename: "daten.zip", contentType: "application/zip", data: zipSync({ "q3.csv": new TextEncoder().encode("a,b\n1,2") }) },
      { filename: "weitergeleitet.eml", contentType: "message/rfc822", data: mail("inner@x", "Innen", "Inhalt der weitergeleiteten Mail") },
      { filename: "setup.exe", contentType: "application/octet-stream", data: noise(200) },
    ]);
  const attachments = () => [...dataset.docs.values()].filter((d) => d.meta["kind"] === "attachment");

  it("uploads attachments as their own documents, before the mail", async () => {
    await seed(server, "alice", "INBOX", [{ raw: withAttachments() }]);
    const order: string[] = [];
    dataset.beforeUpload = (f) => void order.push(f.name);
    const r = await sync("full");
    expect(r.attachmentsUploaded).toHaveLength(3);
    expect(order.at(-1)).toMatch(/Mit Anhängen/);
    const atts = attachments();
    expect(atts.map((d) => d.meta["filename"]).sort()).toEqual(["bericht.pdf", "daten.zip/q3.csv", "weitergeleitet.eml"]);
    expect(atts.every((d) => d.meta["parent_message_id"] === "att@x" && d.status === "COMPLETED")).toBe(true);
    const inner = atts.find((d) => d.meta["filename"] === "weitergeleitet.eml")!;
    expect(inner.name).toMatch(/\.md$/);
    expect(inner.content).toContain("Inhalt der weitergeleiteten Mail");
    expect(dataset.byMessageId("att@x")[0]!.content).toContain("setup.exe (not indexed)");
  });

  it("after a failure mid-way, the retry uploads only what is missing and the mail last", async () => {
    await seed(server, "alice", "INBOX", [{ raw: withAttachments() }]);
    dataset.beforeUpload = (f) => {
      if (f.name.startsWith("daten.zip")) throw new Error("network down");
    };
    const r = await sync("full");
    expect(r.failed).toHaveLength(1);
    expect(dataset.byMessageId("att@x")).toEqual([]);
    expect(attachments()).toHaveLength(1);

    dataset.beforeUpload = () => undefined;
    const before = dataset.calls.upload;
    await sync("incremental");
    expect(dataset.calls.upload - before).toBe(3); // two missing attachments + the mail
    expect(attachments()).toHaveLength(3);
    expect(dataset.byMessageId("att@x")).toHaveLength(1);
  });

  it("skips an attachment RAGFlow rejects, and still indexes the mail", async () => {
    await seed(server, "alice", "INBOX", [{ raw: withAttachments() }]);
    dataset.beforeUpload = (f) => {
      if (f.name.startsWith("bericht")) throw new RagflowError("The file type is not supported", "POST /datasets/x/documents", 200, 102);
    };
    const r = await sync("full");
    expect(r.failed).toEqual([]);
    expect(r.attachmentsSkipped).toHaveLength(1);
    expect(dataset.byMessageId("att@x")).toHaveLength(1);
    expect(attachments()).toHaveLength(2);
    expect(dataset.byMessageId("att@x")[0]!.meta["skipped_attachments"]).toHaveLength(1);
  });

  it("remembers rejected attachments on the mail and retries them on the next full sync", async () => {
    await seed(server, "alice", "INBOX", [{ raw: withAttachments() }]);
    let refuse = true;
    dataset.beforeUpload = (f) => {
      if (refuse && f.name.startsWith("bericht")) throw new RagflowError("storage hiccup", "POST /datasets/x/documents", 200, 100);
    };
    await sync("full");
    // An incremental run does not look at existing mails.
    await seed(server, "alice", "INBOX", [{ raw: mail("other@x", "Andere", "x") }]);
    await sync("incremental");
    expect(attachments()).toHaveLength(2);

    // Still refused: stays remembered.
    const again = await sync("full");
    expect(again.attachmentsRetried).toBe(1);
    expect(again.attachmentsSkipped).toHaveLength(1);
    expect(dataset.byMessageId("att@x")[0]!.meta["skipped_attachments"]).toHaveLength(1);

    refuse = false;
    const before = dataset.calls.upload;
    const r = await sync("full");
    expect(r.attachmentsRetried).toBe(1);
    expect(dataset.calls.upload - before).toBe(1);
    expect(attachments()).toHaveLength(3);
    expect(dataset.byMessageId("att@x")[0]!.meta["skipped_attachments"]).toBeUndefined();
    expect((await sync("full")).attachmentsRetried).toBe(0);
  });

  it("moves attachments' folders with their mail, and deletes them with it", async () => {
    const [uid] = await seed(server, "alice", "INBOX", [{ raw: withAttachments() }]);
    await sync("full");
    const client = await server.client("alice");
    await client.mailboxCreate("Archiv.2025");
    await client.mailboxOpen("INBOX");
    expect(await client.messageMove(String(uid), "Archiv.2025", { uid: true })).toBeTruthy();
    await client.logout();
    await sync("full");
    expect(attachments().every((d) => JSON.stringify(d.meta["folder"]) === '["alice/Archiv/2025"]')).toBe(true);

    const c2 = await server.client("alice");
    await c2.mailboxOpen("Archiv.2025");
    await c2.messageDelete("1:*", { uid: true });
    await c2.logout();
    const r = await sync("full");
    expect(r.deleted).toHaveLength(4);
    expect(dataset.docs.size).toBe(0);
  });

  it("gives attachments their mail's flags, and catches up attachments uploaded without them", async () => {
    await seed(server, "alice", "INBOX", [{ raw: withAttachments(), flags: ["\\Seen"] }]);
    await sync("full");
    expect(attachments().every((d) => JSON.stringify(d.meta["flags"]) === '["seen"]')).toBe(true);

    // Uploaded by an older version: the mail is up to date, its attachments lack flags.
    for (const d of attachments()) delete d.meta["flags"];
    const r = await sync("full");
    expect(r.updated).toHaveLength(1);
    expect(attachments().every((d) => JSON.stringify(d.meta["flags"]) === '["seen"]')).toBe(true);
    expect((await sync("full")).updated).toEqual([]);
  });

  it("deletes duplicate attachment documents on a full sync", async () => {
    await seed(server, "alice", "INBOX", [{ raw: withAttachments() }]);
    await sync("full");
    const one = attachments()[0]!;
    dataset.add({ name: "copy", content: "", meta: { ...one.meta }, status: "COMPLETED" });
    await sync("full");
    expect(attachments()).toHaveLength(3);
  });
});

describe("finding indexed mails: lookups or listing", () => {
  /** Record every unfiltered walk through the dataset (filtered lookups are not walks). */
  const countWalks = () => {
    const walks = { full: 0 };
    const realDocuments = dataset.documents.bind(dataset);
    dataset.documents = (options = {}) => {
      if (!options.metadata && !options.withoutMetadata && !options.status) walks.full++;
      return realDocuments(options);
    };
    // The fake counts by listing; the real count is a single request, so it is no walk.
    dataset.countDocuments = async (options = {}) => {
      const docs = [];
      for await (const d of realDocuments(options)) docs.push(d);
      return docs.length;
    };
    return walks;
  };
  /** Message-ID of the third mail document: the one the fake's filters miss with `metadataFilterCap = 2`. */
  const invisibleToFilters = () => {
    const third = [...dataset.docs.values()].filter((d) => d.meta["kind"] === "mail")[2];
    return (third!.meta["message_id"] as string).replace(/^<|>$/g, "");
  };

  it("an incremental run looks up just the mails it sees, and still recognises indexed mails, attachments and parents", async () => {
    const withAttachment = mailWithAttachments("att@x", "Mit Anhang", "Siehe Anhang.", [
      { filename: "bericht.pdf", contentType: "application/pdf", data: "%PDF-1.4 fake" },
    ]);
    await seed(server, "alice", "INBOX", [{ raw: withAttachment }, { raw: mail("q@x", "Frage", "Can we meet at 11am or 3pm?") }]);
    await sync("full");
    // A copy of the indexed mail in another folder, and a reply whose parent only RAGFlow has.
    await seed(server, "alice", "Archiv.2025", [{ raw: withAttachment }]);
    await seed(server, "alice", "INBOX", [{ raw: mail("re@x", "Re: Frage", "ok, at 3pm\n\nOn Mon Anna wrote:\n> Can we meet at 11am or 3pm?", "q@x") }]);
    const walks = countWalks();
    const r = await sync("incremental");
    expect(walks.full).toBe(0);
    expect(r.uploaded).toHaveLength(1);
    expect(dataset.byMessageId("att@x")).toHaveLength(1);
    const expected = new Set(["alice/INBOX", "alice/Archiv/2025"]);
    expect(new Set(folders("att@x") as string[])).toEqual(expected);
    const attachments = [...dataset.docs.values()].filter((d) => d.meta["kind"] === "attachment");
    expect(attachments).toHaveLength(1);
    expect(new Set(attachments[0]!.meta["folder"] as string[])).toEqual(expected);
    expect(dataset.byMessageId("re@x")[0]!.content).toContain(EXCERPT_HEADING);
  });

  it("recognises a mail without Message-ID in a new folder by lookup", async () => {
    await seed(server, "alice", "INBOX", [{ raw: fixture("no-message-id.eml") }]);
    await sync("full");
    await seed(server, "alice", "Archiv.2025", [{ raw: fixture("no-message-id.eml") }]);
    const walks = countWalks();
    const r = await sync("incremental");
    expect(walks.full).toBe(0);
    expect(r.uploaded).toEqual([]);
    expect(dataset.docs.size).toBe(1);
    expect([...dataset.docs.values()][0]!.meta["folder"]).toContain("alice/Archiv/2025");
  });

  it("lists every document where RAGFlow's metadata filters miss documents (unpatched server)", async () => {
    await seed(server, "alice", "INBOX", [1, 2, 3].map((i) => ({ raw: mail(`f${i}@x`, `F${i}`, `f${i}`) })));
    await sync("full");
    // Like unpatched RAGFlow with its 10,000: the filters know only 2 of the 3 documents.
    dataset.metadataFilterCap = 2;
    const unknown = invisibleToFilters();
    await seed(server, "alice", "Archiv.2025", [{ raw: mail(unknown, "F", "f") }]);
    const walks = countWalks();
    const log = memoryLogger();
    const r = await sync("incremental", { metadataFilterWindow: 2, log });
    expect(walks.full).toBe(1);
    expect(log.lines.some((l) => l.startsWith("warning:") && l.includes("metadata filters miss documents"))).toBe(true);
    expect(r.uploaded).toEqual([]);
    for (const i of [1, 2, 3]) expect(dataset.byMessageId(`f${i}@x`)).toHaveLength(1);
  });

  it("the lookups would have uploaded a duplicate there (the check above is needed)", async () => {
    await seed(server, "alice", "INBOX", [1, 2, 3].map((i) => ({ raw: mail(`g${i}@x`, `G${i}`, `g${i}`) })));
    await sync("full");
    dataset.metadataFilterCap = 2;
    const unknown = invisibleToFilters();
    await seed(server, "alice", "Archiv.2025", [{ raw: mail(unknown, "G", "g") }]);
    // A window the dataset does not exceed: the check passes, and the lookup misses the mail.
    await sync("incremental", { metadataFilterWindow: 10 });
    expect(dataset.byMessageId(unknown)).toHaveLength(2);
  });

  it("lists every document when there are more Message-IDs to look up than the limit", async () => {
    await seed(server, "alice", "INBOX", [{ raw: mail("l1@x", "L1", "l1") }]);
    await sync("full");
    await seed(server, "alice", "INBOX", [{ raw: mail("l2@x", "L2", "l2") }, { raw: mail("l3@x", "L3", "l3") }]);
    const walks = countWalks();
    const r = await sync("incremental", { lookupLimit: 1 });
    expect(walks.full).toBe(1);
    expect(r.uploaded).toHaveLength(2);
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
