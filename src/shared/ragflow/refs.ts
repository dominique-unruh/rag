/**
 * Parsing the ways a user may point at one RAGFlow document on the command line.
 *
 * Accepted:
 *   - a URL copied from the web UI's location bar, e.g.
 *     `https://…/chunk/parsed/chunks?id=<dataset>&doc_id=<document>`
 *     (the dataset id may also be called `dataset_id` or `kb_id`, and the query
 *     may sit in the `#` fragment for hash-routed pages);
 *   - `<dataset id>/<document id>`;
 *   - a bare document id (the caller then has to search the datasets).
 *
 * Anything else is returned as `{ kind: "other" }`, so a command can add its
 * own formats (the mail command accepts Message-IDs).
 */

export type DocumentRef =
  | { kind: "id"; datasetId: string | undefined; documentId: string }
  | { kind: "other"; text: string };

/** RAGFlow ids are 32 lowercase hex characters (UUIDs without dashes). */
const ID = /^[0-9a-f]{32}$/;

export function parseDocumentRef(input: string): DocumentRef {
  const text = input.trim();
  if (ID.test(text)) return { kind: "id", datasetId: undefined, documentId: text };
  const [, datasetPart, documentPart] = /^([0-9a-f]{32})\/([0-9a-f]{32})$/.exec(text) ?? [];
  if (datasetPart && documentPart) return { kind: "id", datasetId: datasetPart, documentId: documentPart };
  if (/^https?:\/\//i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw new Error(`not a valid URL: ${text}`);
    }
    // Hash-routed pages keep their query after the "#".
    const hashQuery = url.hash.includes("?") ? new URLSearchParams(url.hash.slice(url.hash.indexOf("?") + 1)) : undefined;
    const param = (name: string) => url.searchParams.get(name) ?? hashQuery?.get(name) ?? undefined;
    const documentId = param("doc_id") ?? param("document_id");
    if (!documentId || !ID.test(documentId)) throw new Error(`no document id (doc_id=…) in URL: ${text}`);
    const datasetId = param("id") ?? param("dataset_id") ?? param("kb_id");
    return { kind: "id", datasetId: datasetId && ID.test(datasetId) ? datasetId : undefined, documentId };
  }
  return { kind: "other", text };
}
