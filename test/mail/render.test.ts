import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EXCERPT_HEADING, QUOTE_OMITTED, REST_OMITTED, splitTextQuote, withParentExcerpt } from "../../src/mail/quotes.ts";
import { messageIds } from "../../src/mail/parse.ts";
import { type MailDocument, type RenderContext, renderMail } from "../../src/mail/render.ts";
import { DOCUMENT_NAME_BUDGET } from "../../src/shared/ragflow/index.ts";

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
    expect(doc.content).toMatch(/^Link: \[open mail\]\(https:\/\/mail-link\.example\.org\/#reply-2%40example\.org&[^()\s]*\)$/m);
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

  it("keeps long names with quotes within RAGFlow's limit, with room for a duplicate suffix", async () => {
    // fetch sends `"` as %22, so RAGFlow saw these names grow past 255 characters.
    const subject = `Antrag "${"Ü".repeat(150)}" ${"x".repeat(150)}`;
    const raw =
      `From: =?UTF-8?Q?J=C3=BCrgen?= <j@example.org>\r\nTo: b@example.org\r\nSubject: =?UTF-8?B?${Buffer.from(subject).toString("base64")}?=\r\n` +
      `Date: Mon, 2 Nov 2026 10:00:00 +0100\r\nMessage-ID: <long@example.org>\r\nContent-Type: text/plain; charset=utf-8\r\n` +
      `MIME-Version: 1.0\r\n\r\nHi\r\n`;
    const doc = await renderMail(new TextEncoder().encode(raw), { locations: [], flags: [], mailLinkBase: BASE });
    expect(doc.name).not.toContain('"');
    expect([...doc.name].length).toBeLessThanOrEqual(DOCUMENT_NAME_BUDGET);
    expect(doc.name).toMatch(/^2026-11-02 Antrag 'Ü+' x+ — Jürgen\.md$/);
  });
});

describe("quote mode decision", () => {
  it("keeps the whole quote by default when the parent is not known to be indexed", async () => {
    for (const parentKnown of [undefined, false]) {
      const doc = await render("plain-reply.eml", parentKnown === undefined ? {} : { parentKnown });
      expect(doc.content).toContain("> wann ist die Klausur?");
      expect(doc.content).not.toContain(EXCERPT_HEADING);
    }
  });

  it("trims to an excerpt when the parent is indexed", async () => {
    const doc = await render("plain-reply.eml", { parentKnown: true });
    expect(doc.content).toContain(EXCERPT_HEADING);
  });

  it("never trims a mail without In-Reply-To in trim-if-parent-known mode", async () => {
    const doc = await render("short-reply.eml", { parentKnown: true });
    expect(doc.content).toContain(EXCERPT_HEADING);
    const raw = readFileSync(new URL("../fixtures/mail/short-reply.eml", import.meta.url), "utf8").replace(/^In-Reply-To:.*\n/m, "");
    const noParent = await renderMail(new TextEncoder().encode(raw), { locations: [], flags: [], mailLinkBase: BASE, parentKnown: true });
    expect(noParent.content).toContain("We should meet before the exam.");
  });

  it("honours keep and trim regardless of the parent", async () => {
    expect((await render("plain-reply.eml", { quotes: "keep", parentKnown: true })).content).not.toContain(EXCERPT_HEADING);
    expect((await render("plain-reply.eml", { quotes: "trim" })).content).toContain(EXCERPT_HEADING);
  });
});

describe("quote trimming with parent excerpt", () => {
  const trim = { quotes: "trim" } as const;

  it("plain text: keeps the attribution and the parent's text, drops nothing of the own text", async () => {
    const doc = await render("plain-reply.eml", trim);
    expect(doc.content).toContain("Raum 9U10");
    expect(doc.content).toContain("Tel. +49 241 555-0100");
    expect(doc.content).toContain(
      `${EXCERPT_HEADING}\nAm 01.11.2026 um 09:12 schrieb Bob Muster <bob@example.org>:\n> Hallo Anna,\n> wann ist die Klausur?\n>\n> Bob`,
    );
    // The whole parent fit, and nothing older was quoted: no "rest omitted" marker.
    expect(doc.content).not.toContain(REST_OMITTED);
  });

  it("a very short reply gets a long excerpt, cut at a boundary, without older ancestors", async () => {
    const doc = await render("short-reply.eml", trim);
    expect(doc.content).toContain(`\n\nok, at 3pm\n\n${EXCERPT_HEADING}\n`);
    expect(doc.content).toContain("On Wed, Nov 11, 2026 at 15:40 Anna Beispiel <anna@example.org> wrote:");
    expect(doc.content).toContain("> can we meet tomorrow to prepare the crypto exam? I could do 11am or 3pm, in");
    expect(doc.content).not.toContain("We should meet before the exam.");
    expect(doc.content).toContain(" …");
    expect(doc.content.trim().endsWith(REST_OMITTED)).toBe(true);
    const excerpt = doc.content.slice(doc.content.indexOf(EXCERPT_HEADING), doc.content.indexOf(REST_OMITTED));
    expect(excerpt.length).toBeGreaterThan(600);
    expect(excerpt.length).toBeLessThan(1300);
  });

  it("a long own text gets only the minimum excerpt", () => {
    const own = "x ".repeat(1000).trim();
    const quoted = `On Mon, Anna wrote:\n${"> Satz eins ist wichtig. ".repeat(40)}`;
    const out = withParentExcerpt(own, quoted, { target: 800, min: 200, max: 1000 });
    const excerpt = out.slice(out.indexOf(EXCERPT_HEADING));
    expect(excerpt.length).toBeLessThan(400);
    expect(excerpt).toContain("> Satz eins ist wichtig.");
  });

  it("keeps interleaved quotes (own text after them)", async () => {
    const doc = await render("interleaved.eml", { ...trim, parentKnown: true });
    expect(doc.content).toContain("> Raum 9U10?");
    expect(doc.content).toContain("Clara übernimmt.");
    expect(doc.content).not.toContain(EXCERPT_HEADING);
  });

  it("Gmail HTML: removes the quote container but keeps the parent as excerpt", async () => {
    const doc = await render("gmail-quote.eml", trim);
    expect(doc.content).toContain("Ich übernehme die Aufsicht.");
    expect(doc.content).toContain(`${EXCERPT_HEADING}\nOn Mon, Nov 2, 2026 Anna wrote:\n> die Klausur findet am 14. Februar statt.`);
  });

  it("Outlook HTML: cuts at the reply header and keeps the parent's text as excerpt", async () => {
    const doc = await render("outlook.eml", trim);
    expect(doc.content).toContain("Reisekostenabrechnung ist genehmigt");
    expect(doc.content).toContain(`${EXCERPT_HEADING}\nVon: Anna Beispiel\n> Ist meine Abrechnung schon durch?`);
    expect(doc.content).not.toContain("Gesendet");
  });

  it("does not treat a forward block (From:/Date:) as a quote", () => {
    const text = "Siehe unten.\n\n---------- Forwarded message ---------\nFrom: X <x@y>\nDate: Mon\n\nInhalt";
    expect(splitTextQuote(text)).toBeUndefined();
  });

  it("recognises an Outlook plain-text reply header", () => {
    const split = splitTextQuote("Passt.\n\nVon: Anna\nGesendet: Montag\nAn: Bob\n\nAlte Nachricht");
    expect(split).toEqual({ own: "Passt.", quoted: "Von: Anna\nGesendet: Montag\nAn: Bob\n\nAlte Nachricht" });
    expect(withParentExcerpt(split!.own, split!.quoted)).toBe(`Passt.\n\n${EXCERPT_HEADING}\nVon: Anna\n> Alte Nachricht`);
  });

  it("falls back to the plain omission marker if the quote has no readable parent text", () => {
    expect(withParentExcerpt("Danke!", "On Mon, Anna wrote:")).toBe(`Danke!\n\n${QUOTE_OMITTED}`);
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
    expect(doc.attachments.map((a) => a.name)).toEqual(["photo.png", "report.pdf", "Bericht, final.txt"]);
    expect(doc.content).toContain("Attachments: photo.png, report.pdf, Bericht, final.txt");
    // RAGFlow splits list values at commas, so the metadata copy avoids them.
    expect(doc.metaFields["attachments"]).toEqual(["photo.png", "report.pdf", "Bericht final.txt"]);
  });

  it("keeps small inline images when the threshold is lowered", async () => {
    const doc = await render("inline-images.eml", { body: { minImageBytes: 0 } });
    expect(doc.content).toContain("![Logo](data:image/png;base64,");
  });

  it("renders a mail whose cid: references are not valid percent-encoding (seen in spam)", async () => {
    const raw = [
      "From: Shop <shop@example.org>",
      "To: Bob <bob@example.org>",
      "Subject: Angebot",
      "Date: Mon, 02 Nov 2026 10:00:00 +0100",
      "Message-ID: <spam-cid@example.org>",
      "Content-Type: text/html; charset=utf-8",
      "",
      '<p>Rabatt 50%</p><img src="cid:img%zz01" alt="Banner"><a href="x"><img src="cid:100%"></a>',
      "",
    ].join("\r\n");
    const doc = await renderMail(new TextEncoder().encode(raw), { locations: [], flags: [], mailLinkBase: BASE });
    expect(doc.content).toContain("Rabatt 50%");
    expect(doc.content).not.toContain("cid:");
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
