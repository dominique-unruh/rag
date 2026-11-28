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
 *  3. **Quoted history at the end** is trimmed if the caller asks for it
 *     (the decision depends on whether the parent mail is indexed; see
 *     render.ts). An excerpt of the direct parent is kept (quotes.ts).
 *     Interleaved quotes (own text after them) are always kept.
 */
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import { contentIdOfCidUrl, type MailPart } from "./parse.ts";
import { type ExcerptOptions, splitTextQuote, withParentExcerpt } from "./quotes.ts";

export interface BodyOptions {
  /** Trim trailing quoted history, keeping an excerpt of the parent (default false). */
  trimQuotes?: boolean;
  /** Length of the parent excerpt when trimming. */
  excerpt?: ExcerptOptions;
  /** Inline images smaller than this many bytes are dropped (default 4096). */
  minImageBytes?: number;
}

export interface RenderedBody {
  markdown: string;
  /** True if quoted history was trimmed. */
  quoteTrimmed: boolean;
  /** Content-IDs of the inline images that were embedded. */
  embeddedImages: string[];
}

export function renderBody(
  html: string | undefined,
  text: string | undefined,
  inline: Map<string, MailPart>,
  options: BodyOptions = {},
): RenderedBody {
  const minImageBytes = options.minImageBytes ?? 4096;
  if (html?.trim()) return renderHtml(html, inline, options, minImageBytes);
  const plain = normaliseText(text ?? "");
  const split = options.trimQuotes ? splitTextQuote(plain) : undefined;
  if (!split) return { markdown: plain, quoteTrimmed: false, embeddedImages: [] };
  return { markdown: withParentExcerpt(split.own, split.quoted, options.excerpt), quoteTrimmed: true, embeddedImages: [] };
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

function renderHtml(html: string, inline: Map<string, MailPart>, options: BodyOptions, minImageBytes: number): RenderedBody {
  const { document } = parseHTML(`<!doctype html><html><body>${extractBody(html)}</body></html>`);
  const body = document.body;
  for (const el of body.querySelectorAll("script, style, head, meta, title, noscript, link")) el.remove();

  const embeddedImages = rewriteImages(body, inline, minImageBytes);
  const removed = options.trimQuotes ? removeTrailingQuote(document, body) : undefined;

  const own = toMarkdown(body.innerHTML);
  if (removed === undefined) return { markdown: own, quoteTrimmed: false, embeddedImages };
  // The excerpt and markers are added after conversion, so turndown cannot escape them.
  return { markdown: withParentExcerpt(own, toMarkdown(removed), options.excerpt), quoteTrimmed: true, embeddedImages };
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
      const cid = contentIdOfCidUrl(src.slice(4));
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
 * Remove trailing quoted history and return the removed HTML (in document
 * order), or undefined if there is none.
 *
 * Two kinds of markers: "cut from here" markers (Outlook) remove the marker and
 * everything after it; quote containers (Gmail/Thunderbird/Apple) are removed
 * only if nothing but whitespace follows them, so interleaved replies survive.
 */
function removeTrailingQuote(document: Document, body: HTMLElement): string | undefined {
  const cut = firstMatch(body, CUT_FROM_HERE) ?? [...body.querySelectorAll("div")].find((d) => OUTLOOK_SEPARATOR.test(d.getAttribute("style") ?? ""));
  if (cut) {
    // Outlook often puts an <hr> right before the header block.
    const prev = previousElement(cut);
    const removed = removeFromHere(cut, body);
    if (prev?.tagName === "HR") prev.remove();
    return removed;
  }
  for (const selector of QUOTE_CONTAINERS) {
    const candidates = [...body.querySelectorAll(selector)];
    // Last container first: the outermost trailing quote is the one to remove.
    for (const quote of candidates.reverse()) {
      if (!quote.isConnected || !onlyWhitespaceAfter(document, body, quote)) continue;
      const attribution = attributionBefore(quote);
      const removed = (attribution ? attribution.outerHTML : "") + quote.outerHTML;
      quote.remove();
      attribution?.remove();
      return removed;
    }
  }
  return undefined;
}

function firstMatch(root: HTMLElement, selectors: string[]): Element | undefined {
  for (const s of selectors) {
    const el = root.querySelector(s);
    if (el) return el;
  }
  return undefined;
}

/**
 * Remove `node`, its following siblings, and the following siblings of every
 * ancestor below `root`. Returns the removed content as HTML in document order.
 */
function removeFromHere(node: Element, root: HTMLElement): string {
  const removed: string[] = [node.outerHTML];
  let current: Node | null = node;
  while (current && current !== root) {
    while (current.nextSibling) {
      const sibling: ChildNode = current.nextSibling;
      removed.push(sibling.nodeType === 1 ? (sibling as Element).outerHTML : (sibling.textContent ?? ""));
      sibling.remove();
    }
    current = current.parentNode;
  }
  node.remove();
  return removed.join("");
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
  return /(wrote|schrieb|a écrit)\b.*:\s*$/i.test(text) && text.length < 300 ? prev : null;
}

function toMarkdown(html: string): string {
  const service = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });
  // Links whose text is the URL itself read better as the bare URL.
  service.addRule("bareLinks", {
    filter: (node) => node.nodeName === "A" && node.getAttribute("href") === node.textContent,
    replacement: (content) => content,
  });
  return tidy(service.turndown(html));
}

/** Collapse runs of blank lines and trim trailing whitespace per line. */
function tidy(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/[ \t\u00a0]+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const normaliseText = tidy;
