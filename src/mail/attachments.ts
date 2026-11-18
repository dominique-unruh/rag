/**
 * Mail attachments → files to index as their own documents (PLAN.md §6.3).
 *
 * Every real attachment is listed in the mail's text ("Attachments: …"),
 * whether or not it can be indexed, so a search for "the .tex file Bob sent"
 * still finds the mail. What becomes a document:
 *
 *  - files RAGFlow can parse (by extension; see {@link RAGFLOW_EXTENSIONS});
 *  - text files with other extensions (.tex, .ics, .vcf, …), uploaded with an
 *    extra `.txt` suffix so RAGFlow's text parser takes them;
 *  - members of ZIP and tar(.gz) archives, recursively, within limits that
 *    protect against zip bombs;
 *  - attached mails (.eml / message/rfc822), which the sync renders like mails.
 *
 * Skipped: tiny images (signature logos), files over the size limit, formats
 * nothing can read (listed as "not indexed"), and exact duplicates.
 */
import { createHash } from "node:crypto";
import { gunzipSync, unzipSync } from "fflate";
import type { MailPart } from "./parse.ts";

export interface AttachmentOptions {
  /** Index attachments at all (default true). */
  enabled?: boolean;
  /** Larger attachments (and archive members) are not indexed (default 20 MB). */
  maxBytes?: number;
  /** Images smaller than this are dropped entirely (logos, spacers; default 4096). */
  minImageBytes?: number;
  /** Nested archives deeper than this are not opened (default 2). */
  archiveMaxDepth?: number;
  /** At most this many files are taken from one archive (default 200). */
  archiveMaxMembers?: number;
  /** At most this many bytes are unpacked from one archive (default 200 MB). */
  archiveMaxTotalBytes?: number;
}

/** One file that becomes a document. */
export interface AttachmentFile {
  /** Path for display and metadata, e.g. `daten.zip/tabellen/q3.xlsx`. */
  path: string;
  /** File name used for the upload; its extension selects RAGFlow's parser. */
  uploadName: string;
  contentType: string;
  data: Uint8Array;
  sha256: string;
  /** An attached mail: render it like a mail before uploading. */
  isMail: boolean;
}

/** One top-level attachment: how it appears in the mail's text, and what gets indexed. */
export interface AttachmentEntry {
  name: string;
  /** Text for the "Attachments:" line, e.g. `daten.zip (3 files)` or `x.tex (not indexed)`. */
  label: string;
  files: AttachmentFile[];
}

/**
 * Extensions RAGFlow v1.0.0 parses (internal/utility/file.go GetFileType),
 * minus video (admitted at upload but never parsed).
 */
export const RAGFLOW_EXTENSIONS = new Set([
  "pdf", "xls", "et", "ett", "xlsx", "csv", "doc", "wps", "wpt", "docx", "ppt", "dps", "dpt", "pptx",
  "html", "htm", "md", "markdown", "mdx", "txt", "py", "js", "java", "c", "cpp", "h", "php", "go", "ts",
  "sh", "cs", "kt", "sql", "epub", "json", "jsonl", "ldjson", "msg",
  "wav", "mp3", "aac", "flac", "ogg", "opus", "wma", "aiff", "ape", "alac", "wv",
  "png", "jpg", "jpeg", "gif", "bmp", "tiff", "tif", "webp", "svg", "ico", "avif", "heic", "apng",
]);

/** Text formats RAGFlow does not know by extension; indexed as plain text. */
const TEXT_EXTENSIONS = new Set([
  "tex", "bib", "sty", "cls", "ics", "vcf", "log", "xml", "yml", "yaml", "toml", "ini", "cfg", "conf",
  "rst", "org", "adoc", "asc", "srt", "vtt", "tsv", "rs", "rb", "pl", "lua", "scala", "hs", "ml", "r",
  "m", "jl", "swift", "dart", "css", "scss", "lean", "v", "thy", "patch", "diff",
]);

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "bmp", "tiff", "tif", "webp", "svg", "ico", "avif", "heic", "apng"]);

/** Extensions for parts without a usable file name. */
const MIME_EXTENSIONS: Record<string, string> = {
  "application/pdf": "pdf",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/vnd.ms-outlook": "msg",
  "application/zip": "zip",
  "application/x-zip-compressed": "zip",
  "application/gzip": "gz",
  "application/x-tar": "tar",
  "message/rfc822": "eml",
  "text/plain": "txt",
  "text/html": "html",
  "text/calendar": "ics",
  "text/vcard": "vcf",
  "text/x-vcard": "vcf",
  "text/csv": "csv",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
};

const UNSUPPORTED_ARCHIVES = new Set(["7z", "rar", "bz2", "xz", "zst"]);

interface Limits {
  maxBytes: number;
  minImageBytes: number;
  maxDepth: number;
  maxMembers: number;
  maxTotalBytes: number;
}

/** Expand a mail's attachment parts into list entries and indexable files. */
export function expandAttachments(parts: MailPart[], options: AttachmentOptions = {}): AttachmentEntry[] {
  const limits: Limits = {
    maxBytes: options.maxBytes ?? 20 * 1024 * 1024,
    minImageBytes: options.minImageBytes ?? 4096,
    maxDepth: options.archiveMaxDepth ?? 2,
    maxMembers: options.archiveMaxMembers ?? 200,
    maxTotalBytes: options.archiveMaxTotalBytes ?? 200 * 1024 * 1024,
  };
  const seen = new Set<string>();
  const entries: AttachmentEntry[] = [];
  for (const part of parts) {
    const name = fileName(part);
    const ext = extension(name);
    // Tiny images are decoration (logos, spacers): not even worth listing.
    if (IMAGE_EXTENSIONS.has(ext) && part.data.length < limits.minImageBytes) continue;
    if (options.enabled === false) {
      entries.push({ name, label: name, files: [] });
      continue;
    }
    const { files, note } = classify(name, part.mimeType, part.data, limits, 0);
    const unique = files.filter((f) => !seen.has(f.sha256) && seen.add(f.sha256));
    entries.push({ name, label: note ? `${name} (${note})` : name, files: unique });
  }
  return entries;
}

/** Decide what to do with one file (top-level attachment or archive member). */
function classify(path: string, mimeType: string, data: Uint8Array, limits: Limits, depth: number): { files: AttachmentFile[]; note?: string } {
  const name = path.split("/").pop() ?? path;
  const ext = extension(name);
  if (data.length > limits.maxBytes) return { files: [], note: "too large, not indexed" };

  if (ext === "zip" || ext === "gz" || ext === "tgz" || ext === "tar") {
    if (depth >= limits.maxDepth) return { files: [], note: "nested too deep, not indexed" };
    const members = unpack(ext, name, data, limits);
    if (typeof members === "string") return { files: [], note: members };
    const files: AttachmentFile[] = [];
    for (const m of members) files.push(...classify(`${path}/${m.path}`, "", m.data, limits, depth + 1).files);
    return { files, note: files.length ? `${files.length} ${files.length === 1 ? "file" : "files"} indexed` : "nothing indexable inside" };
  }
  if (UNSUPPORTED_ARCHIVES.has(ext)) return { files: [], note: "archive format not supported, not indexed" };
  if (IMAGE_EXTENSIONS.has(ext) && data.length < limits.minImageBytes) return { files: [] };

  const file = (uploadName: string, isMail = false): AttachmentFile => ({
    path,
    uploadName,
    contentType: mimeType || "application/octet-stream",
    data,
    sha256: createHash("sha256").update(data).digest("hex"),
    isMail,
  });
  if (ext === "eml" || mimeType === "message/rfc822") return { files: [file(withExtension(name, "eml"), true)] };
  if (RAGFLOW_EXTENSIONS.has(ext)) return { files: [file(name)] };
  if (TEXT_EXTENSIONS.has(ext) || (mimeType.startsWith("text/") && looksLikeText(data))) return { files: [file(`${name}.txt`)] };
  return { files: [], note: "not indexed" };
}

/**
 * Unpack an archive's regular files. Returns an explanation instead if the
 * archive is damaged, encrypted, or exceeds the limits (checked against the
 * declared sizes before decompressing, so a zip bomb is never inflated).
 */
function unpack(ext: string, name: string, data: Uint8Array, limits: Limits): { path: string; data: Uint8Array }[] | string {
  try {
    if (ext === "zip") {
      let count = 0;
      let total = 0;
      let tooBig = false;
      const files = unzipSync(data, {
        filter: (f) => {
          if (f.name.endsWith("/") || isJunkPath(f.name)) return false;
          count++;
          total += f.originalSize;
          if (count > limits.maxMembers || total > limits.maxTotalBytes) tooBig = true;
          return !tooBig && f.originalSize <= limits.maxBytes;
        },
      });
      if (tooBig) return "archive too large, not indexed";
      return Object.entries(files).map(([path, content]) => ({ path, data: content }));
    }
    let tar = data;
    if (ext === "gz" || ext === "tgz") {
      // The gzip footer states the unpacked size (mod 2^32): check before inflating.
      const declared = data.length >= 4 ? new DataView(data.buffer, data.byteOffset + data.length - 4, 4).getUint32(0, true) : 0;
      if (declared > limits.maxTotalBytes) return "archive too large, not indexed";
      tar = gunzipSync(data);
      // A plain .gz of a single file (not a tarball): treat as that file.
      if (ext === "gz" && !/\.tar\.gz$/i.test(name)) return [{ path: name.replace(/\.gz$/i, ""), data: tar }];
    }
    return untar(tar, limits);
  } catch {
    return "damaged or encrypted archive, not indexed";
  }
}

/** Minimal ustar reader: regular files only, with the same limits as ZIP. */
function untar(data: Uint8Array, limits: Limits): { path: string; data: Uint8Array }[] | string {
  const files: { path: string; data: Uint8Array }[] = [];
  let total = 0;
  for (let offset = 0; offset + 512 <= data.length; ) {
    const header = data.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const field = (start: number, length: number) => new TextDecoder().decode(header.subarray(start, start + length)).replace(/\0.*$/s, "");
    const size = Number.parseInt(field(124, 12).trim() || "0", 8);
    const type = field(156, 1);
    const prefix = field(345, 155);
    const path = prefix ? `${prefix}/${field(0, 100)}` : field(0, 100);
    const body = offset + 512;
    if ((type === "0" || type === "") && !isJunkPath(path)) {
      total += size;
      if (files.length + 1 > limits.maxMembers || total > limits.maxTotalBytes) return "archive too large, not indexed";
      if (size <= limits.maxBytes) files.push({ path, data: data.subarray(body, body + size) });
    }
    offset = body + Math.ceil(size / 512) * 512;
  }
  return files;
}

/** macOS resource forks and similar noise inside archives. */
function isJunkPath(path: string): boolean {
  return /(^|\/)(__MACOSX|\.DS_Store|Thumbs\.db|desktop\.ini)(\/|$)/i.test(path) || /(^|\/)\._/.test(path);
}

function fileName(part: MailPart): string {
  const given = part.filename?.trim();
  if (given) return given.replace(/[\\/]/g, "_");
  return `unnamed.${MIME_EXTENSIONS[part.mimeType] ?? "bin"}`;
}

function extension(name: string): string {
  return name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
}

function withExtension(name: string, ext: string): string {
  return extension(name) === ext ? name : `${name}.${ext}`;
}

/** Heuristic: valid UTF-8 (or Latin-1-ish) without NUL bytes in the first 8 KB. */
function looksLikeText(data: Uint8Array): boolean {
  return !data.subarray(0, 8192).includes(0);
}
