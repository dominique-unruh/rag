/**
 * Mail body → Markdown.
 *
 * HTML bodies are cleaned with a DOM (linkedom) and converted with turndown;
 * plain-text bodies are used as they are. Cleaning does three things:
 *
 *  1. **Remote images are removed** (their alt text is kept). RAGFlow's parser
 *     would otherwise download them from the server, which fetches tracking
 *     pixels and leaks that the mail was "opened".
 *  2. **Inline images** (`cid:` references) are embedded as `data:` URIs, so
 *     RAGFlow can extract them (and describe them, if vision enhancement is on).
 *     Tiny images (spacers, tracking pixels, small logos) are dropped.
 *  3. **Quoted history at the end** (the earlier mails a reply quotes) is
 *     trimmed, because those mails are indexed on their own. Quotes with
 *     the author's own text after them (interleaved replies) are kept, since
 *     there they are needed to understand the reply.
 */
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import type { MailPart } from "./parse.ts";

export interface BodyOptions {
  /** Trim trailing quoted history (default true). */
  trimQuotes?: boolean;
  /** Inline images smaller than this many bytes are dropped (default 4096). */
  minImageBytes?: number;
}

export interface RenderedBody {
  markdown: string;
  /** True if quoted history was removed. */
  quoteTrimmed: boolean;
  /** Content-IDs of the inline images that were embedded. */
  embeddedImages: string[];
}

/** Placeholder text inserted where quoted history was removed. */
export const QUOTE_OMITTED = "[Earlier messages quoted here were omitted.]";

export function renderBody(
  html: string | undefined,
  text: string | undefined,
  inline: Map<string, MailPart>,
  options: BodyOptions = {},
): RenderedBody {
  const trimQuotes = options.trimQuotes ?? true;
  const minImageBytes = options.minImageBytes ?? 4096;
  if (html?.trim()) return renderHtml(html, inline, trimQuotes, minImageBytes);
  const plain = normaliseText(text ?? "");
  if (!trimQuotes) return { markdown: plain, quoteTrimmed: false, embeddedImages: [] };
  const trimmed = trimTextQuotes(plain);
  return { markdown: trimmed.text, quoteTrimmed: trimmed.trimmed, embeddedImages: [] };
}

// ---------------------------------------------------------------------------
// HTML

/**
 * Elements that start the quoted history of a reply and everything after it
 * (Outlook places its "From: … Sent: …" block and the quote as following
 * siblings, not inside one container).
 */
const CUT_FROM_HERE = ["#divRplyFwdMsg", "#appendonsend", "div[id^='mail-editor-reference-message']"];

/** Containers that hold quoted history themselves (Gmail, Thunderbird, Apple Mail). */
const QUOTE_CONTAINERS = ["div.gmail_quote", "blockquote[type='cite']", "div.moz-cite-prefix + blockquote"];

/** Outlook desktop: a div with a top border introduces the quoted header block. */
const OUTLOOK_SEPARATOR = /border-top\s*:\s*solid\s+#(E1E1E1|B5C4DF)/i;

function renderHtml(html: string, inline: Map<string, MailPart>, trimQuotes: boolean, minImageBytes: number): RenderedBody {
  const { document } = parseHTML(`<!doctype html><html><body>${extractBody(html)}</body></html>`);
  const body = document.body;
  for (const el of body.querySelectorAll("script, style, head, meta, title, noscript, link")) el.remove();

  const embeddedImages = rewriteImages(body, inline, minImageBytes);
  let quoteTrimmed = false;
  if (trimQuotes) quoteTrimmed = trimHtmlQuotes(document, body);

  // The "omitted" note is added after conversion, so turndown cannot escape it.
  let markdown = tidyMarkdown(turndown().turndown(body.innerHTML));
  if (quoteTrimmed) markdown = `${markdown}\n\n${QUOTE_OMITTED}`;
  return { markdown, quoteTrimmed, embeddedImages };
}

/** The content of `<body>` if the HTML is a full document; otherwise the HTML itself. */
function extractBody(html: string): string {
  return html.match(/<body[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? html;
}

/**
 * Apply the image rules to every `<img>`. Returns the embedded Content-IDs.
 * `data:` images already in the HTML are kept if large enough; everything
 * else that is not a known `cid:` part is remote and gets removed.
 */
function rewriteImages(body: HTMLElement, inline: Map<string, MailPart>, minImageBytes: number): string[] {
  const embedded: string[] = [];
  for (const img of [...body.querySelectorAll("img")]) {
    const src = (img.getAttribute("src") ?? "").trim();
    const alt = (img.getAttribute("alt") ?? "").trim();
    if (src.toLowerCase().startsWith("cid:")) {
      const cid = decodeURIComponent(src.slice(4)).toLowerCase();
      const part = inline.get(cid);
      if (part && part.data.length >= minImageBytes) {
        img.setAttribute("src", `data:${part.mimeType};base64,${Buffer.from(part.data).toString("base64")}`);
        embedded.push(cid);
        continue;
      }
      img.remove();
    } else if (src.toLowerCase().startsWith("data:image/") && approxDataUriBytes(src) >= minImageBytes) {
      continue;
    } else if (alt) {
      // Remote (or too small): keep what the image said, not the image.
      // Parentheses, not brackets: turndown would escape brackets.
      img.replaceWith(img.ownerDocument.createTextNode(`(image: ${alt})`));
    } else {
      img.remove();
    }
  }
  return embedded;
}

function approxDataUriBytes(uri: string): number {
  const comma = uri.indexOf(",");
  return comma < 0 ? 0 : Math.floor(((uri.length - comma - 1) * 3) / 4);
}

/**
 * Remove trailing quoted history. Returns true if something was removed.
 *
 * Two kinds of markers: "cut from here" markers (Outlook) remove the marker and
 * everything after it; quote containers (Gmail/Thunderbird/Apple) are removed
 * only if nothing but whitespace follows them, so interleaved replies survive.
 */
function trimHtmlQuotes(document: Document, body: HTMLElement): boolean {
  const cut = firstMatch(body, CUT_FROM_HERE) ?? [...body.querySelectorAll("div")].find((d) => OUTLOOK_SEPARATOR.test(d.getAttribute("style") ?? ""));
  if (cut) {
    // Outlook often puts an <hr> right before the header block.
    const prev = previousElement(cut);
    removeFromHere(cut, body);
    if (prev?.tagName === "HR") prev.remove();
    return true;
  }
  for (const selector of QUOTE_CONTAINERS) {
    const candidates = [...body.querySelectorAll(selector)];
    // Last container first: the outermost trailing quote is the one to remove.
    for (const quote of candidates.reverse()) {
      if (!quote.isConnected || !onlyWhitespaceAfter(document, body, quote)) continue;
      const attribution = attributionBefore(quote);
      quote.remove();
      attribution?.remove();
      return true;
    }
  }
  return false;
}

function firstMatch(root: HTMLElement, selectors: string[]): Element | undefined {
  for (const s of selectors) {
    const el = root.querySelector(s);
    if (el) return el;
  }
  return undefined;
}

/** Remove `node`, its following siblings, and the following siblings of every ancestor below `root`. */
function removeFromHere(node: Element, root: HTMLElement): void {
  let current: Node | null = node;
  while (current && current !== root) {
    while (current.nextSibling) current.nextSibling.remove();
    current = current.parentNode;
  }
  node.remove();
}

function previousElement(node: Element): Element | null {
  let prev = node.previousSibling;
  while (prev && prev.nodeType !== 1) {
    if (prev.textContent?.trim()) return null;
    prev = prev.previousSibling;
  }
  return prev as Element | null;
}

/** True if no text other than whitespace follows `node` in document order. */
function onlyWhitespaceAfter(document: Document, body: HTMLElement, node: Element): boolean {
  // Insert a marker after the node and look at the text behind it.
  const marker = "\u0000QUOTE-END\u0000";
  const markerNode = document.createTextNode(marker);
  node.after(markerNode);
  const after = (body.textContent ?? "").split(marker)[1] ?? "";
  markerNode.remove();
  return after.replace(/\u00a0/g, " ").trim() === "";
}

/**
 * The attribution line right before a quote ("On … wrote:", "Am … schrieb:",
 * Thunderbird's moz-cite-prefix div), so it can be removed together with it.
 */
function attributionBefore(quote: Element): Element | null {
  const prev = previousElement(quote);
  if (!prev) return null;
  if (prev.classList.contains("moz-cite-prefix") || prev.classList.contains("gmail_attr")) return prev;
  const text = prev.textContent?.trim() ?? "";
  return ATTRIBUTION.test(text) && text.length < 300 ? prev : null;
}


function turndown(): TurndownService {
  const service = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });
  // Links whose text is the URL itself read better as the bare URL.
  service.addRule("bareLinks", {
    filter: (node) => node.nodeName === "A" && node.getAttribute("href") === node.textContent,
    replacement: (content) => content,
  });
  return service;
}

/** Collapse runs of blank lines and trim trailing whitespace per line. */
function tidyMarkdown(md: string): string {
  return md
    .split("\n")
    .map((l) => l.replace(/[ \t\u00a0]+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ---------------------------------------------------------------------------
// Plain text

/**
 * Attribution lines that introduce a quote, in the languages that occur in
 * the mailboxes (English, German) plus a generic "<date> … <address>:" form.
 */
const ATTRIBUTION =
  /^(on\b.*\bwrote:|am\b.*\bschrieb\b.*:|.*\bschrieb\b.*:|.*\bwrote:|le\b.*\ba écrit\s*:|-+\s*(original message|ursprüngliche nachricht|originalnachricht)\s*-+)$/i;

/**
 * Outlook plain-text reply header: "From:/Von:" followed by "Sent:/Gesendet:".
 * Deliberately not "Date:": Gmail's *forward* block uses "From:/Date:", and a
 * forwarded mail is new content that must be kept.
 */
const OUTLOOK_TEXT_HEADER = /^(from|von):\s/i;
const OUTLOOK_TEXT_SENT = /^(sent|gesendet):\s/i;

function normaliseText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/[ \t\u00a0]+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Remove a trailing quote block ("> …" lines at the end) together with its
 * attribution line, or an Outlook-style "From:/Sent:" header and everything
 * after it. Interleaved quotes (own text after them) are kept.
 */
export function trimTextQuotes(text: string): { text: string; trimmed: boolean } {
  const lines = text.split("\n");

  // Outlook style: "-----Original Message-----" or "From: …" + "Sent: …" ends the reply.
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim() ?? "";
    const outlookHeader = OUTLOOK_TEXT_HEADER.test(line) && OUTLOOK_TEXT_SENT.test(lines[i + 1]?.trim() ?? "");
    const separator = /^-+\s*(original message|ursprüngliche nachricht|originalnachricht)\s*-+$/i.test(line);
    if ((outlookHeader || separator) && i > 0) {
      return { text: finish(lines.slice(0, i)), trimmed: true };
    }
  }

  // Classic style: a block of "> " lines (and blanks) at the very end.
  let end = lines.length;
  while (end > 0 && !lines[end - 1]?.trim()) end--;
  let start = end;
  while (start > 0 && (lines[start - 1]?.startsWith(">") || !lines[start - 1]?.trim())) start--;
  const quoted = lines.slice(start, end).some((l) => l.startsWith(">"));
  if (!quoted || start === 0) return { text, trimmed: false };
  // Include the attribution line (possibly wrapped over two lines) right above the quote.
  for (const span of [1, 2]) {
    const candidate = lines.slice(start - span, start).join(" ").trim();
    if (start - span >= 0 && ATTRIBUTION.test(candidate)) {
      start -= span;
      break;
    }
  }
  return { text: finish(lines.slice(0, start)), trimmed: true };
}

function finish(lines: string[]): string {
  return `${lines.join("\n").trim()}\n\n${QUOTE_OMITTED}`;
}
