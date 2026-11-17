/**
 * Neutralise remote images before a document is uploaded to RAGFlow.
 *
 * RAGFlow's HTML and Markdown parsers download every `http(s)` image a
 * document references (verified in v1.0.0: html_parser.go, markdown_parser.go;
 * there is no setting to turn this off, and blocking RAGFlow's network access
 * would also break chat features such as web search). For mail that means
 * tracking pixels get loaded. Other parsers (PDF, Office, EPUB, text) never
 * fetch anything from document content.
 *
 * So every HTML/Markdown document goes through this pass on upload:
 * images whose source is not a `data:` URI are replaced by their alt text.
 * Only the affected spans change; all other bytes stay exactly as they were.
 *
 * Charset handling: documents are processed as Latin-1 strings, which map
 * bytes to characters one-to-one. Tag and Markdown syntax is ASCII in every
 * ASCII-compatible charset (UTF-8, ISO-8859-x, Windows-125x), so the rewriting
 * works without knowing the charset, and untouched bytes, as well as alt texts
 * copied from the document, keep their original encoding. UTF-16 documents
 * (BOM) are converted to UTF-8 first.
 */
import { fromMarkdown } from "mdast-util-from-markdown";
import type { Nodes, Definition } from "mdast";

/** Which parser RAGFlow uses for a file name, as far as remote images matter. */
export function remoteImageFormat(fileName: string): "html" | "markdown" | undefined {
  const ext = fileName.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  if (ext === "html" || ext === "htm") return "html";
  if (ext === "md" || ext === "markdown" || ext === "mdx") return "markdown";
  return undefined;
}

/** Result of neutralising one document. */
export interface Neutralised {
  data: Uint8Array;
  /** Number of image references that were replaced. */
  removed: number;
}

/** Neutralise remote images in an HTML or Markdown document given as bytes. */
export function neutraliseRemoteImages(data: Uint8Array, format: "html" | "markdown"): Neutralised {
  const utf16 = data[0] === 0xff && data[1] === 0xfe ? "utf-16le" : data[0] === 0xfe && data[1] === 0xff ? "utf-16be" : undefined;
  if (utf16) {
    // Rare; convert to UTF-8 (with BOM, so RAGFlow detects it) and continue.
    const text = new TextDecoder(utf16).decode(data);
    const utf8 = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text.replace(/^\ufeff/, ""))]);
    return neutraliseRemoteImages(utf8, format);
  }
  const text = Buffer.from(data).toString("latin1");
  const result = format === "html" ? neutraliseHtml(text) : neutraliseMarkdown(text);
  if (result.removed === 0) return { data, removed: 0 };
  return { data: new Uint8Array(Buffer.from(result.text, "latin1")), removed: result.removed };
}

/** A source is local (allowed) only if it is a data: URI. */
function isLocal(url: string | null | undefined): boolean {
  return (url ?? "").trim().toLowerCase().startsWith("data:");
}

/** How a removed image appears in the text. Parentheses keep Markdown and HTML intact. */
function placeholder(alt: string): string {
  const clean = alt.replace(/\s+/g, " ").trim();
  return clean ? `(image: ${clean})` : "";
}

// ---------------------------------------------------------------------------
// HTML (also used for raw HTML inside Markdown)

/** Tags that can load an image or other media from a URL. */
const MEDIA_TAG = /<(img|image|source|picture|input|video|audio|embed|object|iframe)\b(?:\s+(?:[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)|\s*\/)*\s*>/gi;
/** URL-carrying attributes of those tags. */
const URL_ATTR = /\s([a-z:-]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
const URL_ATTRS = new Set(["src", "srcset", "href", "xlink:href", "poster", "data", "background", "lowsrc", "dynsrc"]);

/**
 * Replace every media tag that references a non-data URL. An `<img>` becomes
 * its alt text; other media tags are dropped (a `<picture>` keeps its fallback
 * `<img>`, which is handled on its own).
 */
export function neutraliseHtml(html: string): { text: string; removed: number } {
  let removed = 0;
  const text = html.replace(MEDIA_TAG, (tag: string, name: string) => {
    if (name.toLowerCase() === "picture") return tag;
    let remote = false;
    let alt = "";
    for (const m of tag.matchAll(URL_ATTR)) {
      const attr = (m[1] ?? "").toLowerCase();
      const value = m[3] ?? m[4] ?? m[5] ?? "";
      if (attr === "alt") alt = value;
      if (attr === "type" && name.toLowerCase() === "input" && value.toLowerCase() !== "image") return tag;
      if (URL_ATTRS.has(attr) && value.trim() && !isLocal(value)) remote = true;
    }
    if (!remote) return tag;
    removed++;
    return name.toLowerCase() === "img" ? escapeHtmlText(placeholder(decodeEntities(alt))) : "";
  });
  return { text, removed };
}

function decodeEntities(s: string): string {
  return s.replace(/&(amp|lt|gt|quot|#39|apos);/g, (_m, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'" })[e] ?? _m);
}

function escapeHtmlText(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// ---------------------------------------------------------------------------
// Markdown

/**
 * Replace remote Markdown images (inline `![alt](url)` and reference-style
 * `![alt][id]`) by their alt text, and neutralise raw HTML media tags inside
 * the Markdown. Uses a CommonMark parser so code spans/blocks, escapes and
 * nested brackets are handled correctly (code is never touched).
 */
export function neutraliseMarkdown(markdown: string): { text: string; removed: number } {
  const tree = fromMarkdown(markdown);
  const definitions = new Map<string, Definition>();
  walk(tree, (node) => {
    if (node.type === "definition") definitions.set(node.identifier, node);
  });

  const edits: { start: number; end: number; text: string }[] = [];
  let removed = 0;
  walk(tree, (node) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    if (node.type === "image" && !isLocal(node.url)) {
      edits.push({ start, end, text: escapeMarkdownText(placeholder(node.alt ?? "")) });
      removed++;
    } else if (node.type === "imageReference") {
      const def = definitions.get(node.identifier);
      if (def && !isLocal(def.url)) {
        edits.push({ start, end, text: escapeMarkdownText(placeholder(node.alt ?? "")) });
        removed++;
      }
    } else if (node.type === "html") {
      const html = neutraliseHtml(markdown.slice(start, end));
      if (html.removed) {
        edits.push({ start, end, text: html.text });
        removed += html.removed;
      }
    }
  });

  // Apply from the end so earlier offsets stay valid.
  let text = markdown;
  for (const e of edits.sort((a, b) => b.start - a.start)) text = text.slice(0, e.start) + e.text + text.slice(e.end);
  return { text, removed };
}

/** Escape characters that would turn the placeholder back into Markdown syntax. */
function escapeMarkdownText(s: string): string {
  return s.replace(/([\\[\]!`*_<>])/g, "\\$1");
}

function walk(node: Nodes, visit: (node: Nodes) => void): void {
  visit(node);
  if ("children" in node) for (const child of node.children) walk(child, visit);
}
