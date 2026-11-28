/**
 * Raw RFC 5322 mail → a normalised structure the renderer can work with.
 *
 * MIME decoding (transfer encodings, charsets, RFC 2047 headers, multipart
 * trees) is done by postal-mime. This module only normalises its output:
 * bare Message-IDs, lowercased addresses, parsed dates, and a split of the
 * non-body parts into "inline images referenced by the HTML" and "real
 * attachments".
 */
import { createHash } from "node:crypto";
import PostalMime, { type Address, type Attachment, type Email } from "postal-mime";

/** A sender/recipient. `address` is lowercased; `name` is the display name (may be empty). */
export interface Person {
  name: string;
  address: string;
}

/** A MIME part that is not the body text. */
export interface MailPart {
  filename: string | undefined;
  mimeType: string;
  /** Content-ID without angle brackets, if any. */
  contentId: string | undefined;
  disposition: string | undefined;
  data: Uint8Array;
}

export interface ParsedMail {
  /** Bare Message-ID (no `<>`); `generated:<sha256>` if the mail has none. */
  messageId: string;
  /** True if {@link messageId} was generated because the header was missing. */
  messageIdGenerated: boolean;
  inReplyTo: string[];
  references: string[];
  subject: string;
  from: Person | undefined;
  to: Person[];
  cc: Person[];
  /** Parsed Date header (absolute instant), if present and valid. */
  date: Date | undefined;
  /** UTC offset of the Date header in minutes (e.g. +60 for +0100); 0 if unknown. */
  dateOffsetMinutes: number;
  /** List-Id without angle brackets, if any. */
  listId: string | undefined;
  html: string | undefined;
  text: string | undefined;
  /** Every non-body part; see {@link splitParts} for inline vs. attachment. */
  parts: MailPart[];
  /** The body is encrypted (S/MIME or PGP) and cannot be read. */
  encrypted: boolean;
}

/** Parse a raw mail. Never throws for malformed headers; missing fields stay empty. */
export async function parseMail(raw: Uint8Array): Promise<ParsedMail> {
  const email: Email = await PostalMime.parse(raw, { attachmentEncoding: "arraybuffer" });
  const ownId = messageIds(email.messageId)[0];
  const parts = email.attachments.map(toPart);
  return {
    messageId: ownId ?? `generated:${createHash("sha256").update(raw).digest("hex")}`,
    messageIdGenerated: ownId === undefined,
    inReplyTo: messageIds(email.inReplyTo),
    references: messageIds(email.references),
    subject: (email.subject ?? "").replace(/\s+/g, " ").trim(),
    from: email.from ? people([email.from])[0] : undefined,
    to: people(email.to ?? []),
    cc: people(email.cc ?? []),
    ...parseDate(email),
    listId: headerValue(email, "list-id")?.match(/<([^>]+)>/)?.[1] ?? headerValue(email, "list-id")?.trim(),
    html: email.html,
    text: email.text,
    parts,
    encrypted: parts.some((p) => ENCRYPTED_TYPES.has(p.mimeType)) && !email.html && !email.text?.trim(),
  };
}

/** MIME types that carry an encrypted body (PGP/MIME, S/MIME). */
const ENCRYPTED_TYPES = new Set([
  "application/pgp-encrypted",
  "application/pkcs7-mime",
  "application/x-pkcs7-mime",
]);

/**
 * The Content-ID a `cid:` URL refers to (the part after `cid:`), lowercased
 * for matching. RFC 2392 percent-encodes it, but mails in the wild (spam
 * especially) contain invalid sequences such as a lone `%`; then the URL is
 * taken as written instead of failing the whole mail ("URI malformed").
 */
export function contentIdOfCidUrl(ref: string): string {
  try {
    return decodeURIComponent(ref).toLowerCase();
  } catch {
    return ref.toLowerCase();
  }
}

/**
 * Split the non-body parts into inline images (referenced from the HTML via
 * `cid:`) and real attachments. An image that is marked inline but not
 * referenced from the HTML would otherwise be invisible, so it counts as an
 * attachment. Signature/encryption plumbing parts are dropped entirely.
 */
export function splitParts(mail: ParsedMail): { inline: Map<string, MailPart>; attachments: MailPart[] } {
  const referenced = new Set<string>();
  for (const m of (mail.html ?? "").matchAll(/cid:([^"'\s)>]+)/gi)) {
    referenced.add(contentIdOfCidUrl(m[1] ?? ""));
  }
  const inline = new Map<string, MailPart>();
  const attachments: MailPart[] = [];
  for (const part of mail.parts) {
    if (PLUMBING_TYPES.has(part.mimeType)) continue;
    const cid = part.contentId?.toLowerCase();
    if (cid && referenced.has(cid) && part.mimeType.startsWith("image/")) inline.set(cid, part);
    else attachments.push(part);
  }
  return { inline, attachments };
}

/** Parts that only exist for signing/encryption and carry no content of their own. */
const PLUMBING_TYPES = new Set([
  "application/pgp-signature",
  "application/pkcs7-signature",
  "application/x-pkcs7-signature",
  "application/pgp-encrypted",
]);

/** All `<id>` tokens of a header, without brackets, in order, de-duplicated. */
export function messageIds(header: string | undefined): string[] {
  if (!header) return [];
  const ids = [...header.matchAll(/<([^<>\s]+)>/g)].map((m) => m[1] ?? "");
  // A Message-ID header without brackets (seen in the wild) is still usable.
  if (ids.length === 0 && /^[^\s<>]+@[^\s<>]+$/.test(header.trim())) ids.push(header.trim());
  return [...new Set(ids.filter(Boolean))];
}

function people(addresses: Address[]): Person[] {
  const result: Person[] = [];
  for (const a of addresses) {
    // Groups ("undisclosed-recipients:;" or named lists) contribute their members.
    for (const m of a.group ?? [a]) {
      if (m.address) result.push({ name: (m.name ?? "").trim(), address: m.address.trim().toLowerCase() });
    }
  }
  return result;
}

function parseDate(email: Email): { date: Date | undefined; dateOffsetMinutes: number } {
  const date = email.date ? new Date(email.date) : undefined;
  if (!date || Number.isNaN(date.getTime())) return { date: undefined, dateOffsetMinutes: 0 };
  // postal-mime gives the instant in UTC; the sender's offset is only in the raw header.
  const m = headerValue(email, "date")?.match(/([+-])(\d{2})(\d{2})\s*(\(.*\))?\s*$/);
  const offset = m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
  return { date, dateOffsetMinutes: offset };
}

function headerValue(email: Email, key: string): string | undefined {
  return email.headers.find((h) => h.key === key)?.value;
}

function toPart(a: Attachment): MailPart {
  const content = a.content;
  const data =
    typeof content === "string"
      ? new TextEncoder().encode(content)
      : content instanceof Uint8Array
        ? content
        : new Uint8Array(content);
  return {
    filename: a.filename ?? undefined,
    mimeType: a.mimeType.toLowerCase(),
    contentId: a.contentId?.replace(/^<|>$/g, ""),
    disposition: a.disposition ?? undefined,
    data,
  };
}
