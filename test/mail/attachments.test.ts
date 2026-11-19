import { gzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { expandAttachments } from "../../src/mail/attachments.ts";
import type { MailPart } from "../../src/mail/parse.ts";
import { attachmentDocument, renderMail } from "../../src/mail/render.ts";
import { mailWithAttachments, noise, tar } from "../helpers/build-mail.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const part = (filename: string | undefined, mimeType: string, data: Uint8Array | string): MailPart => ({
  filename,
  mimeType,
  contentId: undefined,
  disposition: "attachment",
  data: typeof data === "string" ? enc(data) : data,
});

describe("expandAttachments", () => {
  it("indexes what RAGFlow parses, text formats as .txt, and lists the rest as not indexed", () => {
    const entries = expandAttachments([
      part("report.pdf", "application/pdf", "%PDF-1.4 fake"),
      part("paper.tex", "application/x-tex", "\\section{Intro}"),
      part("setup.exe", "application/octet-stream", noise(100)),
      part("einladung.ics", "text/calendar", "BEGIN:VCALENDAR"),
    ]);
    expect(entries.map((e) => e.label)).toEqual(["report.pdf", "paper.tex", "setup.exe (not indexed)", "einladung.ics"]);
    expect(entries.flatMap((e) => e.files.map((f) => f.uploadName))).toEqual(["report.pdf", "paper.tex.txt", "einladung.ics.txt"]);
  });

  it("drops tiny images entirely, keeps real ones", () => {
    const entries = expandAttachments([part("logo.png", "image/png", noise(500)), part("foto.jpg", "image/jpeg", noise(9000))]);
    expect(entries.map((e) => e.name)).toEqual(["foto.jpg"]);
  });

  it("does not index files over the size limit", () => {
    const [entry] = expandAttachments([part("big.pdf", "application/pdf", noise(2000))], { maxBytes: 1000 });
    expect(entry).toMatchObject({ label: "big.pdf (too large, not indexed)", files: [] });
  });

  it("unpacks ZIPs recursively, skipping junk, and labels the count", () => {
    const inner = zipSync({ "deep.md": enc("# tief") });
    const zip = zipSync({
      "daten/q3.csv": enc("a,b\n1,2"),
      "daten/notiz.txt": enc("Hallo"),
      "__MACOSX/daten/._q3.csv": enc("junk"),
      "binary.dat": noise(100),
      "inner.zip": inner,
    });
    const [entry] = expandAttachments([part("daten.zip", "application/zip", zip)]);
    expect(entry!.label).toBe("daten.zip (3 files indexed)");
    expect(entry!.files.map((f) => f.path).sort()).toEqual(["daten.zip/daten/notiz.txt", "daten.zip/daten/q3.csv", "daten.zip/inner.zip/deep.md"]);
  });

  it("stops at the nesting limit", () => {
    const level2 = zipSync({ "x.txt": enc("x") });
    const level1 = zipSync({ "l2.zip": level2 });
    const [entry] = expandAttachments([part("l1.zip", "application/zip", level1)], { archiveMaxDepth: 1 });
    expect(entry!.files).toEqual([]);
  });

  it("refuses archives over the member or size limit before inflating them", () => {
    const many = zipSync(Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`f${i}.txt`, enc("x")])));
    expect(expandAttachments([part("many.zip", "application/zip", many)], { archiveMaxMembers: 3 })[0]!.label).toBe(
      "many.zip (archive too large, not indexed)",
    );
    // 10 MB of zeros compress to a few KB: declared size counts, not compressed size.
    const bomb = zipSync({ "zeros.txt": new Uint8Array(10 * 1024 * 1024) });
    expect(expandAttachments([part("bomb.zip", "application/zip", bomb)], { archiveMaxTotalBytes: 1024 * 1024 })[0]!.label).toBe(
      "bomb.zip (archive too large, not indexed)",
    );
  });

  it("reports damaged archives and unsupported archive formats", () => {
    const entries = expandAttachments([part("kaputt.zip", "application/zip", noise(300)), part("x.7z", "application/x-7z-compressed", noise(300))]);
    expect(entries.map((e) => e.label)).toEqual(["kaputt.zip (damaged or encrypted archive, not indexed)", "x.7z (archive format not supported, not indexed)"]);
  });

  it("reads tar, tar.gz and plain .gz", () => {
    const tarball = tar({ "a/eins.txt": "eins", "zwei.md": "# zwei" });
    const entries = expandAttachments([
      part("x.tar", "application/x-tar", tarball),
      part("y.tar.gz", "application/gzip", gzipSync(tarball)),
      part("log.txt.gz", "application/gzip", gzipSync(enc("log line"))),
    ]);
    expect(entries.map((e) => e.files.map((f) => f.path))).toEqual([
      ["x.tar/a/eins.txt", "x.tar/zwei.md"],
      // Same contents as x.tar: deduplicated by hash.
      [],
      ["log.txt.gz/log.txt"],
    ]);
  });

  it("marks attached mails, also unnamed message/rfc822 parts", () => {
    const entries = expandAttachments([part(undefined, "message/rfc822", "Subject: x\r\n\r\nbody"), part("fwd.eml", "message/rfc822", "Subject: y\r\n\r\nb")]);
    expect(entries.map((e) => e.files[0]?.uploadName)).toEqual(["unnamed.eml", "fwd.eml"]);
    expect(entries.every((e) => e.files[0]?.isMail)).toBe(true);
  });

  it("can be switched off (attachments only listed)", () => {
    const [entry] = expandAttachments([part("report.pdf", "application/pdf", "%PDF")], { enabled: false });
    expect(entry).toMatchObject({ label: "report.pdf", files: [] });
  });
});

describe("attachment documents", () => {
  it("are named after file and mail, and carry the link to their mail", async () => {
    const raw = mailWithAttachments("att-1@example.org", "Quartalszahlen", "Anbei.", [
      { filename: "q3.xlsx", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", data: noise(5000) },
      { filename: "paper.tex", contentType: "application/x-tex", data: "\\section{x}" },
      { filename: "daten.zip", contentType: "application/zip", data: zipSync({ "a/b.txt": enc("b") }) },
    ]);
    const doc = await renderMail(enc(raw), { locations: [{ account: "acc", folder: "INBOX" }], flags: ["\\Seen"], mailLinkBase: "https://l.example/" });
    expect(doc.content).toContain("Attachments: q3.xlsx, paper.tex, daten.zip (1 file indexed)");
    const files = doc.attachments.flatMap((a) => a.files);
    const docs = files.map((f) => attachmentDocument(f, doc));
    expect(docs.map((d) => d.name)).toEqual([
      "q3 (2026-11-10 Quartalszahlen).xlsx",
      "paper.tex (2026-11-10 Quartalszahlen).txt",
      "daten.zip › a › b (2026-11-10 Quartalszahlen).txt",
    ]);
    expect(docs[0]!.metaFields).toMatchObject({
      kind: "attachment",
      parent_message_id: "att-1@example.org",
      attachment_id: expect.stringMatching(/^att-1@example\.org#[0-9a-f]{32}$/),
      filename: "q3.xlsx",
      thread_id: "att-1@example.org",
      from: "clara@example.org",
      date: "2026-11-10",
      account: ["acc"],
      folder: ["acc/INBOX"],
      source_url: expect.stringMatching(/^https:\/\/l\.example\/#att-1%40example\.org/),
    });
    expect(docs[0]!.metaFields["flags"]).toEqual(["seen"]);
  });
});
