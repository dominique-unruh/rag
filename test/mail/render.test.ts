import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { QUOTE_OMITTED, trimTextQuotes } from "../../src/mail/body.ts";
import { messageIds } from "../../src/mail/parse.ts";
import { type MailDocument, type RenderContext, renderMail } from "../../src/mail/render.ts";

const BASE = "https://mail-link.example.org/";

async function render(fixture: string, context: Partial<RenderContext> = {}): Promise<MailDocument> {
  const raw = new Uint8Array(readFileSync(new URL(`../fixtures/mail/${fixture}`, import.meta.url)));
  return renderMail(raw, { locations: [], flags: [], mailLinkBase: BASE, ...context });
}

describe("plain-text reply", () => {
  it("writes the header block with decoded subject, people, sender-local date and link", async () => {
    const doc = await render("plain-reply.eml");
    const lines = doc.content.split("\n");
    expect(lines[0]).toBe("# Re: Prüfungstermin Kryptographie");
    expect(doc.content).toContain("From: Anna Beispiel <anna@example.org>");
    expect(doc.content).toContain("To: Bob Muster <bob@example.org>, Clara Test <clara@example.org>");
    expect(doc.content).toContain("Cc: team@example.org");
    expect(doc.content).toContain("Date: 2026-11-02 10:00 +0100");
    expect(doc.content).toMatch(/^Link: https:\/\/mail-link\.example\.org\/#reply-2%40example\.org&/m);
  });

  it("trims the trailing quote with its attribution and keeps the signature", async () => {
    const doc = await render("plain-reply.eml");
    expect(doc.content).toContain("Raum 9U10");
    expect(doc.content).toContain("Tel. +49 241 555-0100");
    expect(doc.content).not.toContain("wann ist die Klausur");
    expect(doc.content).not.toContain("schrieb Bob");
    expect(doc.content.trim().endsWith(QUOTE_OMITTED)).toBe(true);
  });

  it("can keep quotes when trimming is off", async () => {
    const doc = await render("plain-reply.eml", { body: { trimQuotes: false } });
    expect(doc.content).toContain("wann ist die Klausur");
  });

  it("builds the metadata of PLAN.md §6.4", async () => {
    const doc = await render("plain-reply.eml", {
      locations: [{ account: "rwth", folder: "INBOX" }, { account: "rwth", folder: "Archiv" }],
      flags: ["\\Seen", "\\Recent", "$Forwarded"],
    });
    expect(doc.metaFields).toEqual({
      kind: "mail",
      message_id: "reply-2@example.org",
      thread_id: "root-0@example.org",
      in_reply_to: ["question-1@example.org"],
      references: ["root-0@example.org", "question-1@example.org"],
      from: "anna@example.org",
      to: ["bob@example.org", "clara@example.org"],
      cc: ["team@example.org"],
      account: ["rwth"],
      folder: ["rwth/INBOX", "rwth/Archiv"],
      flags: ["seen", "forwarded"],
      date: "2026-11-02",
      datetime: "2026-11-02T09:00:00Z",
      source_url: expect.stringMatching(/^https:\/\/mail-link\.example\.org\/#reply-2%40example\.org/),
    });
  });

  it("names the document by date, subject and sender", async () => {
    expect((await render("plain-reply.eml")).name).toBe("2026-11-02 Re: Prüfungstermin Kryptographie — Anna Beispiel.md");
  });
});

describe("quote trimming", () => {
  it("keeps interleaved quotes (own text after them)", async () => {
    const doc = await render("interleaved.eml");
    expect(doc.content).toContain("> Raum 9U10?");
    expect(doc.content).toContain("Clara übernimmt.");
    expect(doc.content).not.toContain(QUOTE_OMITTED);
  });

  it("removes a trailing Gmail quote container and its attribution", async () => {
    const doc = await render("gmail-quote.eml");
    expect(doc.content).toContain("Ich übernehme die Aufsicht.");
    expect(doc.content).not.toContain("14. Februar");
    expect(doc.content).not.toContain("Anna wrote");
    expect(doc.content).toContain(QUOTE_OMITTED);
  });

  it("cuts Outlook replies at the reply header", async () => {
    const doc = await render("outlook.eml");
    expect(doc.content).toContain("Reisekostenabrechnung ist genehmigt");
    expect(doc.content).not.toContain("Gesendet");
    expect(doc.content).not.toContain("schon durch");
  });

  it("does not cut a forward block that starts with From:/Date:", () => {
    const text = "Siehe unten.\n\n---------- Forwarded message ---------\nFrom: X <x@y>\nDate: Mon\n\nInhalt";
    expect(trimTextQuotes(text)).toEqual({ text, trimmed: false });
  });

  it("cuts an Outlook plain-text reply header", () => {
    const text = "Passt.\n\nVon: Anna\nGesendet: Montag\nAn: Bob\n\nAlte Nachricht";
    expect(trimTextQuotes(text).text).toBe(`Passt.\n\n${QUOTE_OMITTED}`);
  });
});

describe("HTML and images", () => {
  it("converts HTML-only mails and removes remote images but keeps their alt text", async () => {
    const doc = await render("html-only.eml");
    expect(doc.content).toContain("Der **Quantenkaffee** wird ab Montag im Flur ausgeschenkt.");
    expect(doc.content).toContain("[Kaffeeplan](https://kaffee.example.org/details)");
    expect(doc.content).toContain("(image: Kaffeetasse)");
    expect(doc.content).not.toMatch(/tracker|pixel\.gif|tasse\.jpg|track\(\)|color:red/);
    expect(doc.metaFields["list_id"]).toBe("kaffee-news.example.org");
  });

  it("embeds referenced inline images, drops tiny ones, treats unreferenced ones as attachments", async () => {
    const doc = await render("inline-images.eml");
    expect(doc.content).toMatch(/!\[Kaffeeverbrauch\]\(data:image\/png;base64,[A-Za-z0-9+/=]{1000,}\)/);
    expect(doc.content).not.toContain("Logo");
    expect(doc.attachments.map((a) => a.filename)).toEqual(["photo.png", "report.pdf", "Bericht, final.txt"]);
    expect(doc.content).toContain("Attachments: photo.png, report.pdf, Bericht, final.txt");
    // RAGFlow splits list values at commas, so the metadata copy avoids them.
    expect(doc.metaFields["attachments"]).toEqual(["photo.png", "report.pdf", "Bericht final.txt"]);
  });

  it("keeps small inline images when the threshold is lowered", async () => {
    const doc = await render("inline-images.eml", { body: { minImageBytes: 0 } });
    expect(doc.content).toContain("![Logo](data:image/png;base64,");
  });
});

describe("special mails", () => {
  it("generates a stable id and no link for a mail without Message-ID", async () => {
    const a = await render("no-message-id.eml");
    const b = await render("no-message-id.eml");
    expect(a.metaFields["message_id"]).toMatch(/^generated:[0-9a-f]{64}$/);
    expect(a.metaFields["message_id"]).toBe(b.metaFields["message_id"]);
    expect(a.metaFields["source_url"]).toBeUndefined();
    expect(a.content).not.toContain("Link:");
  });

  it("shows forwarded mails inline", async () => {
    const doc = await render("forwarded.eml");
    expect(doc.content).toContain("Zur Info, siehe unten.");
    expect(doc.content).toContain("Die Heizung im 2. OG wird am Dienstag gewartet.");
    expect(doc.content).toContain("Hausmeister <hausmeister@example.org>");
  });

  it("does not index encrypted bodies or their ciphertext parts", async () => {
    const doc = await render("encrypted.eml");
    expect(doc.content).toContain("[This mail is encrypted; its content is not indexed.]");
    expect(doc.content).not.toContain("PGP MESSAGE");
    expect(doc.attachments).toEqual([]);
  });
});

describe("messageIds", () => {
  it("extracts bare ids in order without duplicates", () => {
    expect(messageIds("<a@x> <b@x>\r\n <a@x>")).toEqual(["a@x", "b@x"]);
    expect(messageIds("bare@x")).toEqual(["bare@x"]);
    expect(messageIds(undefined)).toEqual([]);
  });
});
