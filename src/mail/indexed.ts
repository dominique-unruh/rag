/**
 * What the sync knows about the documents already in RAGFlow: mail documents
 * by Message-ID, attachment documents by their mail's Message-ID.
 *
 * Two ways to fill it:
 *  - **Listing** every document of the dataset. Always correct, but on a big
 *    dataset it takes minutes (one request per 100 documents). A full sync
 *    needs it anyway (it must see every document to find deletions).
 *  - **Lookups** by metadata filter (`message_id`, `parent_message_id`) for
 *    just the mails a run has seen: a few requests. Only correct where
 *    RAGFlow's metadata filters are: unpatched RAGFlow (v1.0.0) builds them
 *    from at most 10,000 metadata records, so on a bigger dataset they miss
 *    documents and the sync would upload duplicates (PLAN.md §7).
 *    {@link metadataFiltersReliable} detects that.
 */
import type { StopSignal } from "../shared/stop.ts";
import type { DocumentInfo } from "../shared/ragflow/index.ts";
import type { DatasetPort } from "../shared/ragflow/maintenance.ts";

/** Unpatched RAGFlow's metadata filters see this many documents with metadata, no more. */
export const METADATA_FILTER_WINDOW = 10_000;

/** Message-IDs per lookup request (they go into the URL). */
const LOOKUP_BATCH = 50;

export class IndexedDocuments {
  private readonly mails = new Map<string, DocumentInfo>();
  private readonly attachments = new Map<string, DocumentInfo[]>();
  /** Message-IDs already looked up (with `complete`, every id counts as looked up). */
  private readonly looked = new Set<string>();

  private constructor(
    private readonly dataset: DatasetPort,
    /** Filled from a listing of every document: lookups are answered from memory. */
    readonly complete: boolean,
    /** Every document of the dataset (only with `complete`). */
    readonly all: DocumentInfo[],
  ) {
    for (const d of all) this.add(d);
  }

  /** From a complete listing of the dataset. */
  static fromListing(dataset: DatasetPort, all: DocumentInfo[]): IndexedDocuments {
    return new IndexedDocuments(dataset, true, all);
  }

  /** Empty; {@link load} fetches documents by Message-ID as needed. */
  static byLookup(dataset: DatasetPort): IndexedDocuments {
    return new IndexedDocuments(dataset, false, []);
  }

  /**
   * Make sure the mail documents with these Message-IDs and their attachment
   * documents are known (no-op for a complete listing or ids looked up before).
   */
  async load(messageIds: Iterable<string>): Promise<void> {
    if (this.complete) return;
    const ids = [...new Set(messageIds)].filter((id) => !this.looked.has(id));
    for (let i = 0; i < ids.length; i += LOOKUP_BATCH) {
      const batch = ids.slice(i, i + LOOKUP_BATCH);
      const [mails, attachments] = await Promise.all([
        this.dataset.listDocuments({ metadata: { message_id: batch } }),
        this.dataset.listDocuments({ metadata: { parent_message_id: batch } }),
      ]);
      for (const d of [...mails, ...attachments]) this.add(d);
      for (const id of batch) this.looked.add(id);
    }
  }

  /** The mail document with this Message-ID (only for ids loaded before). */
  mail(messageId: string): DocumentInfo | undefined {
    this.assertLoaded(messageId);
    return this.mails.get(messageId);
  }

  /** The attachment documents of the mail with this Message-ID (only for ids loaded before). */
  attachmentsOf(messageId: string): DocumentInfo[] {
    this.assertLoaded(messageId);
    return this.attachments.get(messageId) ?? [];
  }

  /** Forget deleted documents (e.g. leftovers removed by the repair). */
  remove(ids: Set<string>): void {
    if (!ids.size) return;
    for (const [key, d] of this.mails) if (ids.has(d.id)) this.mails.delete(key);
    for (const [key, list] of this.attachments) this.attachments.set(key, list.filter((d) => !ids.has(d.id)));
    const kept = this.all.filter((d) => !ids.has(d.id));
    this.all.splice(0, this.all.length, ...kept);
  }

  private add(d: DocumentInfo): void {
    const m = d.metaFields;
    // The first mail document per Message-ID counts; later ones are duplicates (a full sync deletes them).
    if (m["kind"] === "mail" && typeof m["message_id"] === "string" && !this.mails.has(m["message_id"])) {
      this.mails.set(m["message_id"], d);
    }
    const parent = m["parent_message_id"];
    if (m["kind"] === "attachment" && typeof parent === "string") {
      const list = this.attachments.get(parent) ?? [];
      // A document can come back from two lookups; keep it once.
      if (!list.some((x) => x.id === d.id)) list.push(d);
      this.attachments.set(parent, list);
    }
  }

  /** A lookup for an id never loaded would silently answer "not indexed" and cause a duplicate upload. */
  private assertLoaded(messageId: string): void {
    if (!this.complete && !this.looked.has(messageId)) throw new Error(`internal error: Message-ID ${messageId} was not looked up`);
  }
}

/**
 * Whether RAGFlow's metadata filters see every document. Unpatched RAGFlow
 * knows exactly {@link METADATA_FILTER_WINDOW} documents with metadata, so its
 * "without metadata" filter reports all others: `total − window` or more
 * (seen: 14,124 → 4,124 and 36,166 → 26,166). A patched server reports only
 * real leftovers of aborted runs. Two cheap requests (counts only).
 */
export async function metadataFiltersReliable(dataset: DatasetPort, window = METADATA_FILTER_WINDOW): Promise<boolean> {
  const total = await dataset.countDocuments();
  if (total <= window) return true;
  const withoutMetadata = await dataset.countDocuments({ withoutMetadata: true });
  return withoutMetadata < total - window;
}

/**
 * Every document of the dataset. Throws if RAGFlow lists fewer than it
 * counts: an incomplete picture would make the sync upload duplicates (or, in
 * a full sync, delete what it missed). Returns undefined when stopped.
 */
export async function listAllDocuments(
  dataset: DatasetPort,
  stop: StopSignal,
  onProgress: (listed: number, expected: number) => void,
): Promise<DocumentInfo[] | undefined> {
  const expected = await dataset.countDocuments();
  const all: DocumentInfo[] = [];
  for await (const d of dataset.documents()) {
    if (stop.requested) return undefined;
    all.push(d);
    if (all.length % 100 === 0) onProgress(all.length, expected);
  }
  if (all.length < expected) {
    throw new Error(`RAGFlow listed only ${all.length} of ${expected} documents; not syncing on an incomplete picture`);
  }
  return all;
}
