/**
 * Quoted history in replies (PLAN.md §6.2).
 *
 * A reply usually quotes the mail it answers, which in turn quotes its own
 * parent, and so on. When the parent mail is indexed on its own, repeating it
 * in every reply only produces near-duplicate search hits, so the quote is
 * trimmed. But a very short reply ("ok, at 3pm") means nothing without what it
 * answers, so an **excerpt of the direct parent** is kept: its first lines, at
 * most as long as needed to give the reply some context.
 *
 * Everything here works on text/Markdown. The HTML path converts the removed
 * quote to Markdown first (blockquotes become `>` lines), so both paths share
 * one excerpt logic.
 */

/** How long the excerpt of the parent may be, in characters. */
export interface ExcerptOptions {
  /** Aim for own text + excerpt ≈ this many characters (default 800). */
  target?: number;
  /** Never shorter than this (default 200). */
  min?: number;
  /** Never longer than this (default 1000). */
  max?: number;
}

/** Marks the removed history when no excerpt could be extracted. */
export const QUOTE_OMITTED = "[Earlier messages quoted here were omitted.]";
/** Introduces the excerpt of the parent mail. */
export const EXCERPT_HEADING = "[Excerpt of the mail this replies to:]";
/** Marks that more quoted history followed the excerpt. */
export const REST_OMITTED = "[Rest of the quoted history omitted.]";

/**
 * Attribution lines that introduce a quote: English, German, French, plus the
 * Outlook "Original Message" separators.
 */
export const ATTRIBUTION =
  /^(on\b.*\bwrote:|am\b.*\bschrieb\b.*:|.*\bschrieb\b.*:|.*\bwrote:|le\b.*\ba écrit\s*:|-+\s*(original message|ursprüngliche nachricht|originalnachricht)\s*-+)$/i;

const SEPARATOR = /^-+\s*(original message|ursprüngliche nachricht|originalnachricht)\s*-+$/i;

/**
 * Outlook reply header: "From:/Von:" followed by "Sent:/Gesendet:".
 * Deliberately not "Date:": Gmail's *forward* block uses "From:/Date:", and a
 * forwarded mail is new content that must be kept.
 */
const OUTLOOK_FROM = /^(from|von):\s/i;
const OUTLOOK_SENT = /^(sent|gesendet):\s/i;
/** Further lines of an Outlook header block (skipped in the excerpt). */
const OUTLOOK_HEADER_LINE = /^(sent|gesendet|to|an|cc|subject|betreff|date|datum|importance|wichtigkeit):\s/i;

/** Strip Markdown bold markers and surrounding whitespace (Outlook HTML headers are bold). */
const plain = (line: string): string => line.replace(/\*\*/g, "").replace(/\s+$/, "").trim();

/**
 * Split plain text into own text and a trailing quote, or return undefined if
 * there is no trailing quote. Recognised: an Outlook header ("From:/Sent:" or
 * an "Original Message" separator) and everything after it; or a block of `>`
 * lines at the very end with its attribution line. Interleaved quotes (own
 * text after them) are not trailing and stay.
 */
export function splitTextQuote(text: string): { own: string; quoted: string } | undefined {
  const lines = text.split("\n");

  for (let i = 1; i < lines.length; i++) {
    const line = plain(lines[i] ?? "");
    if (SEPARATOR.test(line) || (OUTLOOK_FROM.test(line) && OUTLOOK_SENT.test(plain(lines[i + 1] ?? "")))) {
      return { own: lines.slice(0, i).join("\n").trim(), quoted: lines.slice(i).join("\n").trim() };
    }
  }

  let end = lines.length;
  while (end > 0 && !lines[end - 1]?.trim()) end--;
  let start = end;
  while (start > 0 && (lines[start - 1]?.startsWith(">") || !lines[start - 1]?.trim())) start--;
  if (start === 0 || !lines.slice(start, end).some((l) => l.startsWith(">"))) return undefined;
  // Include the attribution line (possibly wrapped over two lines) right above the quote.
  for (const span of [1, 2]) {
    if (start - span >= 0 && ATTRIBUTION.test(lines.slice(start - span, start).join(" ").trim())) {
      start -= span;
      break;
    }
  }
  return { own: lines.slice(0, start).join("\n").trim(), quoted: lines.slice(start, end).join("\n").trim() };
}

/**
 * The direct parent within a removed quote: its attribution line and its own
 * text (top quote level only), plus whether anything followed it.
 */
export function parentOfQuote(quoted: string): { attribution: string | undefined; lines: string[]; more: boolean } {
  const lines = quoted.split("\n");
  let i = 0;
  while (i < lines.length && !lines[i]?.trim()) i++;
  if (SEPARATOR.test(plain(lines[i] ?? ""))) i++;

  let attribution: string | undefined;
  const body: string[] = [];
  let more = false;

  if (OUTLOOK_FROM.test(plain(lines[i] ?? ""))) {
    // Outlook: header block, then the parent's text unquoted, until the next header.
    attribution = plain(lines[i] ?? "");
    i++;
    while (i < lines.length && (OUTLOOK_HEADER_LINE.test(plain(lines[i] ?? "")) || !lines[i]?.trim())) i++;
    for (; i < lines.length; i++) {
      const line = plain(lines[i] ?? "");
      if (SEPARATOR.test(line) || (OUTLOOK_FROM.test(line) && OUTLOOK_SENT.test(plain(lines[i + 1] ?? "")))) {
        more = true;
        break;
      }
      body.push(lines[i] ?? "");
    }
  } else {
    // Classic: optional attribution line(s), then "> " lines of the parent.
    const head: string[] = [];
    while (i < lines.length && lines[i]?.trim() && !lines[i]?.startsWith(">") && head.length < 2) head.push(plain(lines[i++] ?? ""));
    if (head.length) attribution = head.join(" ");
    for (; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (!line.trim()) {
        body.push("");
        continue;
      }
      const level = (line.match(/^(\s*>)+/)?.[0].match(/>/g) ?? []).length;
      const content = line.replace(/^\s*>\s?/, "");
      // A deeper level, or the parent's own attribution of *its* parent, ends the parent.
      if (level === 0 || level >= 2 || ATTRIBUTION.test(content.trim())) {
        more = true;
        break;
      }
      body.push(content);
    }
  }
  return { attribution, lines: trimBlank(body), more };
}

/**
 * Own text + excerpt of the parent + omission marker, as Markdown.
 * `quoted` is the removed quote (text or Markdown with `>` lines).
 */
export function withParentExcerpt(own: string, quoted: string, options: ExcerptOptions = {}): string {
  const target = options.target ?? 800;
  const min = options.min ?? 200;
  const max = options.max ?? 1000;
  // Embedded images say nothing about how much context the text gives.
  const ownLength = own.replace(/\(data:[^)]*\)/g, "").length;
  const budget = Math.max(min, Math.min(max, target - ownLength));

  const parent = parentOfQuote(quoted);
  const excerpt = truncateLines(parent.lines, budget);
  if (excerpt.lines.length === 0) return joinBlocks(own, QUOTE_OMITTED);

  const quotedLines = excerpt.lines.map((l) => (l ? `> ${l}` : ">"));
  const blocks = [own, [EXCERPT_HEADING, ...(parent.attribution ? [parent.attribution] : []), ...quotedLines].join("\n")];
  if (excerpt.truncated || parent.more) blocks.push(REST_OMITTED);
  return joinBlocks(...blocks);
}

/** Whole lines while they fit; the first line that does not fit is cut at a sentence or word boundary. */
function truncateLines(lines: string[], budget: number): { lines: string[]; truncated: boolean } {
  const out: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length <= budget) {
      out.push(line);
      used += line.length + 1;
      continue;
    }
    const room = budget - used;
    // Only start a partial line if a meaningful piece of it fits; either way the
    // excerpt visibly ends with "…" so nobody mistakes it for the whole mail.
    if (room >= 40) out.push(`${cutAtBoundary(line, room)} …`);
    const result = trimBlank(out);
    const last = result.length - 1;
    if (last >= 0 && !result[last]?.endsWith(" …")) result[last] = `${result[last]} …`;
    return { lines: result, truncated: true };
  }
  return { lines: trimBlank(out), truncated: false };
}

function cutAtBoundary(text: string, limit: number): string {
  const head = text.slice(0, limit);
  const sentence = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
  if (sentence >= limit / 2) return head.slice(0, sentence + 1);
  const space = head.lastIndexOf(" ");
  return space > 0 ? head.slice(0, space) : head;
}

function trimBlank(lines: string[]): string[] {
  let a = 0;
  let b = lines.length;
  while (a < b && !lines[a]?.trim()) a++;
  while (b > a && !lines[b - 1]?.trim()) b--;
  // Collapse runs of blank lines to one.
  return lines.slice(a, b).filter((l, i, arr) => l.trim() || arr[i - 1]?.trim());
}

function joinBlocks(...blocks: string[]): string {
  return blocks.filter((b) => b.trim()).join("\n\n");
}
