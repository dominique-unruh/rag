/**
 * Document names RAGFlow accepts.
 *
 * Verified on v1.0.0 (sandbox):
 *   - The limit is 255 *characters* (Python `len`, i.e. code points), not bytes.
 *   - Duplicate names are renamed to `name(1).ext`, `name(2).ext`, …, and the
 *     renamed name must fit as well ("name length is 258 which is larger than 255").
 *   - fetch's multipart encoding sends `"` as `%22` and CR/LF as `%0D`/`%0A`
 *     (WHATWG rule), and RAGFlow stores and counts those three characters
 *     literally. So such characters must not reach the upload at all.
 */

/** RAGFlow's hard limit on a document name, in characters. */
export const MAX_DOCUMENT_NAME = 255;

/** Room kept free for RAGFlow's duplicate suffix, up to `(999)`. */
const DUPLICATE_SUFFIX_ROOM = 5;

/** What a name we generate may use, so that even a renamed duplicate fits. */
export const DOCUMENT_NAME_BUDGET = MAX_DOCUMENT_NAME - DUPLICATE_SUFFIX_ROOM;

/** Length as RAGFlow counts it (code points; a JS string's `.length` counts UTF-16 units). */
export function nameLength(s: string): number {
  return [...s].length;
}

/** The first `max` characters of `s`, never splitting a character. */
export function truncateName(s: string, max: number): string {
  const chars = [...s];
  return chars.length <= max ? s : chars.slice(0, Math.max(0, max)).join("");
}

/**
 * Make text safe for a document name: no control characters (CR/LF would be
 * escaped), no slashes (path-like), `"` replaced by `'` (would arrive as `%22`),
 * whitespace collapsed.
 */
export function cleanNamePart(s: string): string {
  return s
    .replace(/[\p{Cc}/\\]+/gu, " ")
    .replace(/"/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}
