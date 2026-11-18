/**
 * One mail → one RAGFlow document (PLAN.md §6.2, §6.4).
 *
 * The document is Markdown: a header block (subject, people, date, mail-link,
 * attachment list) followed by the body. The header block is in the *text*
 * because RAGFlow does not index metadata; whatever should be findable by
 * search must be written out. The metadata (`meta_fields`) is for filtering,
 * thread navigation and citations.
 */
import { buildMailLink, messageToFields } from "mail-link";
import type { MetaFields } from "../shared/ragflow/index.ts";
import { type BodyOptions, renderBody } from "./body.ts";
import { type AttachmentEntry, type AttachmentFile, type AttachmentOptions, expandAttachments } from "./attachments.ts";
import { type ParsedMail, type Person, parseMail, splitParts } from "./parse.ts";

/** Where a mail was seen; a mail can be in several folders/accounts of one dataset. */
export interface MailLocation {
  account: string;
  folder: string;
}

/**
 * What to do with quoted history at the end of a reply (PLAN.md §6.2):
 *  - `trim-if-parent-known`: trim (keeping an excerpt of the parent) only if
 *    the mail replied to is already indexed; otherwise keep everything, since
 *    the quote may be the only copy of earlier mails;
 *  - `trim`: always trim (keeping the excerpt);
 *  - `keep`: never trim.
 */
export type QuoteMode = "trim-if-parent-known" | "trim" | "keep";
export const QUOTE_MODES: readonly QuoteMode[] = ["trim-if-parent-known", "trim", "keep"];

export interface RenderContext {
  locations: MailLocation[];
  /** Raw IMAP flags, e.g. `\Seen`, `$Forwarded`. */
  flags: string[];
  /** Landing page for mail-links, e.g. https://qis.rwth-aachen.de/people/unruh/tools/mail-link/ */
  mailLinkBase: string;
  /** Default `trim-if-parent-known`. */
  quotes?: QuoteMode;
  /**
   * Whether the mail's parent (its first In-Reply-To id) is or will be indexed
   * in this dataset: already in RAGFlow, or in one of the dataset's IMAP
   * source folders. Supplied by the sync, which knows both sets before it
   * uploads anything, so the result does not depend on processing order.
   * Undefined means "unknown" and counts as no.
   */
  parentKnown?: boolean;
  /** Image threshold and excerpt length; `trimQuotes` is decided from `quotes`. */
  body?: Omit<BodyOptions, "trimQuotes">;
  /** Which attachments become documents (see attachments.ts). */
  attachments?: AttachmentOptions;
}

/** Whether to trim the quoted history of `mail` under `context`. */
export function shouldTrimQuotes(mail: ParsedMail, context: RenderContext): boolean {
  switch (context.quotes ?? "trim-if-parent-known") {
    case "keep":
      return false;
    case "trim":
      return true;
    case "trim-if-parent-known":
      // Without In-Reply-To we cannot tell what is quoted, so keep it.
      return mail.inReplyTo.length > 0 && context.parentKnown === true;
  }
}

export interface MailDocument {
  /** Document name in RAGFlow (ends in `.md`). */
  name: string;
  /** The Markdown text that gets uploaded. */
  content: string;
  metaFields: MetaFields;
  /** Real attachments (not inline images): their list entries and the files to index. */
  attachments: AttachmentEntry[];
  /** The normalised mail, for callers that need more than the document. */
  mail: ParsedMail;
}

/** Parse and render a raw mail. */
export async function renderMail(raw: Uint8Array, context: RenderContext): Promise<MailDocument> {
  return renderParsedMail(await parseMail(raw), raw, context);
}

export function renderParsedMail(mail: ParsedMail, raw: Uint8Array, context: RenderContext): MailDocument {
  const split = splitParts(mail);
  const inline = split.inline;
  // An encrypted mail's parts are ciphertext, not attachments anyone could read.
  const attachments = mail.encrypted
    ? []
    : expandAttachments(split.attachments, { minImageBytes: context.body?.minImageBytes ?? 4096, ...context.attachments });
  const link = mailLink(mail, raw, context.mailLinkBase);
  const attachmentNames = attachments.map((a) => a.name);

  const header: string[] = [`# ${mail.subject || "(no subject)"}`, ""];
  if (mail.from) header.push(`From: ${formatPerson(mail.from)}`);
  if (mail.to.length) header.push(`To: ${mail.to.map(formatPerson).join(", ")}`);
  if (mail.cc.length) header.push(`Cc: ${mail.cc.map(formatPerson).join(", ")}`);
  if (mail.date) header.push(`Date: ${formatLocal(mail.date, mail.dateOffsetMinutes)}`);
  // A Markdown link: viewers show a short label instead of the long URL, and the
  // chat model still sees the URL (to cite it). Parentheses would end the link early.
  if (link) header.push(`Link: [open mail](${link.replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/ /g, "%20")})`);
  if (attachments.length) header.push(`Attachments: ${attachments.map((a) => a.label).join(", ")}`);

  const body = mail.encrypted
    ? "[This mail is encrypted; its content is not indexed.]"
    : renderBody(mail.html, mail.text, inline, { ...context.body, trimQuotes: shouldTrimQuotes(mail, context) }).markdown;

  return {
    name: documentName(mail),
    content: `${header.join("\n")}\n\n${body}\n`,
    metaFields: metaFields(mail, context, link, attachmentNames),
    attachments,
    mail,
  };
}

/**
 * Name and metadata of the document for one attachment file of `mail`.
 *
 * The name puts the attachment first and the mail second, keeping the
 * extension last because it selects RAGFlow's parser:
 * `q3.xlsx (2026-11-10 Quartalszahlen).xlsx`. Archive paths use " › " since
 * RAGFlow names cannot contain "/". The metadata ties the document to its mail
 * (`parent_message_id`) and copies what is useful for filtering and citing.
 */
export function attachmentDocument(
  file: AttachmentFile,
  parent: { mail: ParsedMail; metaFields: MetaFields },
  extension: string = file.uploadName.match(/\.[^.]+$/)?.[0] ?? "",
): { name: string; metaFields: MetaFields } {
  const { mail, metaFields: parentMeta } = parent;
  const date = mail.date ? formatLocal(mail.date, mail.dateOffsetMinutes).slice(0, 10) : "undated";
  // Drop the extension only if it is the upload extension (so "paper.tex" sent
  // as text keeps its ".tex": "paper.tex (…).txt").
  const shown = file.path.replace(/\//g, " › ");
  const stem = extension && shown.toLowerCase().endsWith(extension.toLowerCase()) ? shown.slice(0, -extension.length) : shown;
  const context = ` (${date} ${(mail.subject || "(no subject)").replace(/[\p{Cc}/\\]+/gu, " ").replace(/\s+/g, " ").trim()})`;
  const room = 250 - extension.length - stem.length;
  const name = room > 12 ? `${stem}${context.slice(0, room)}${context.length > room ? "…)" : ""}${extension}` : `${stem.slice(0, 250 - extension.length)}${extension}`;
  const meta: MetaFields = {
    kind: "attachment",
    attachment_id: attachmentId(mail.messageId, file.sha256),
    parent_message_id: mail.messageId,
    // RAGFlow splits values at , ; | (see metaFields).
    filename: file.path.replace(/\s*[,;|、，；]+\s*/g, " "),
    content_type: file.contentType,
    sha256: file.sha256,
  };
  for (const key of ["thread_id", "from", "date", "datetime", "source_url", "account", "folder"]) {
    const v = parentMeta[key];
    if (v !== undefined) meta[key] = v;
  }
  return { name, metaFields: meta };
}

/** Identity of an attachment document: its mail plus its content. */
export function attachmentId(parentMessageId: string, sha256: string): string {
  return `${parentMessageId}#${attachmentHash(sha256)}`;
}

/** The content part of an attachment_id (unique within one mail). */
export function attachmentHash(sha256: string): string {
  return sha256.slice(0, 32);
}

/**
 * The location-dependent metadata (`account`, `folder`, `flags`). These are the
 * fields that change without the mail changing; the sync recomputes them for
 * existing documents. Empty lists are left out.
 */
export function locationMeta(locations: MailLocation[], flags: string[]): MetaFields {
  const meta: MetaFields = {};
  const lists: Record<string, string[]> = {
    account: unique(locations.map((l) => l.account)),
    folder: unique(locations.map((l) => `${l.account}/${l.folder}`)),
    flags: normaliseFlags(flags),
  };
  for (const [key, values] of Object.entries(lists)) if (values.length) meta[key] = values;
  return meta;
}

/** The metadata fields of PLAN.md §6.4. Empty lists and missing values are left out. */
function metaFields(mail: ParsedMail, context: RenderContext, link: string | undefined, attachmentNames: string[]): MetaFields {
  const meta: MetaFields = {
    kind: "mail",
    message_id: mail.messageId,
    // Best effort, no merging: the oldest ancestor the mail itself names.
    thread_id: mail.references[0] ?? mail.inReplyTo[0] ?? mail.messageId,
  };
  const lists: Record<string, string[]> = {
    in_reply_to: mail.inReplyTo,
    references: mail.references,
    to: mail.to.map((p) => p.address),
    cc: mail.cc.map((p) => p.address),
    // RAGFlow splits list values at , ; | — replace them so a filename stays one value.
    attachments: attachmentNames.map((n) => n.replace(/\s*[,;|、，；]+\s*/g, " ")),
  };
  for (const [key, values] of Object.entries(lists)) if (values.length) meta[key] = values;
  Object.assign(meta, locationMeta(context.locations, context.flags));
  if (mail.from) meta["from"] = mail.from.address;
  if (mail.date) {
    meta["date"] = formatLocal(mail.date, mail.dateOffsetMinutes).slice(0, 10);
    meta["datetime"] = mail.date.toISOString().replace(/\.\d{3}Z$/, "Z");
  }
  if (mail.listId) meta["list_id"] = mail.listId;
  if (link) meta["source_url"] = link;
  return meta;
}

/** mail-link URL from the raw headers; none for mails without a real Message-ID. */
function mailLink(mail: ParsedMail, raw: Uint8Array, base: string): string | undefined {
  if (mail.messageIdGenerated) return undefined;
  const fields = messageToFields(new TextDecoder().decode(raw));
  return fields ? buildMailLink(base, fields) : undefined;
}

/**
 * `YYYY-MM-DD <subject> — <sender>.md`, safe for RAGFlow (no slashes or
 * control characters, at most 255 UTF-8 bytes). The name is weighted in
 * RAGFlow's full-text search, so it carries the most telling words.
 */
export function documentName(mail: ParsedMail): string {
  const date = mail.date ? formatLocal(mail.date, mail.dateOffsetMinutes).slice(0, 10) : "undated";
  const sender = mail.from ? mail.from.name || mail.from.address : "unknown sender";
  const clean = (s: string) => s.replace(/[\p{Cc}/\\]+/gu, " ").replace(/\s+/g, " ").trim();
  const subject = clean(mail.subject) || "(no subject)";
  const tail = ` — ${truncateUtf8(clean(sender), 60)}.md`;
  const head = `${date} ${subject}`;
  return `${truncateUtf8(head, MAX_NAME_BYTES - utf8Length(tail))}${tail}`;
}

/** RAGFlow's limit on document names: it says "characters" but counts UTF-8 bytes. */
const MAX_NAME_BYTES = 255;

function utf8Length(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

/** The longest prefix of `s` that fits in `maxBytes` UTF-8 bytes, without splitting a character. */
export function truncateUtf8(s: string, maxBytes: number): string {
  if (utf8Length(s) <= maxBytes) return s;
  let out = "";
  let bytes = 0;
  for (const ch of s) {
    const n = utf8Length(ch);
    if (bytes + n > maxBytes) break;
    out += ch;
    bytes += n;
  }
  return out;
}

function formatPerson(p: Person): string {
  return p.name && p.name.toLowerCase() !== p.address ? `${p.name} <${p.address}>` : p.address;
}

/** `YYYY-MM-DD HH:MM +hhmm` in the sender's own time zone (as the Date header says). */
function formatLocal(date: Date, offsetMinutes: number): string {
  const local = new Date(date.getTime() + offsetMinutes * 60_000);
  const sign = offsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetMinutes);
  const zone = `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}${String(abs % 60).padStart(2, "0")}`;
  return `${local.toISOString().slice(0, 16).replace("T", " ")} ${zone}`;
}


/** `\Seen` → `seen`, `$Forwarded` → `forwarded`; `\Recent` is session state and dropped. */
function normaliseFlags(flags: string[]): string[] {
  return unique(
    flags
      .filter((f) => f.toLowerCase() !== "\\recent")
      .map((f) => f.replace(/^[\\$]/, "").toLowerCase()),
  );
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}
