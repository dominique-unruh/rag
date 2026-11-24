/**
 * In-memory stand-in for a RAGFlow dataset (the DatasetPort subset the sync
 * uses), with RAGFlow's filter semantics and hooks to inject failures.
 */
import type { DocumentInfo, ListDocumentsOptions, MetaFields, UploadFile } from "../../src/shared/ragflow/index.ts";
import type { DatasetPort } from "../../src/shared/ragflow/maintenance.ts";

export interface FakeDocument {
  id: string;
  name: string;
  content: string;
  meta: MetaFields;
  status: string;
}

export class FakeDataset implements DatasetPort {
  readonly id = "fake-dataset";
  readonly docs = new Map<string, FakeDocument>();
  private counter = 0;
  /** Called before each upload; throw to simulate a failure. */
  beforeUpload: (file: UploadFile) => void = () => undefined;
  /** Called after each completed upload (e.g. to request a stop). */
  afterUpload: (doc: FakeDocument) => void = () => undefined;
  /** Called before each metadata update / parse request; throw to simulate a failure. */
  beforeSetMetadata: (documentId: string) => void = () => undefined;
  beforeStartParsing: (documentIds: string[]) => void = () => undefined;
  beforeDelete: (documentIds: string[]) => void = () => undefined;
  /** Simulates RAGFlow's `return_empty_metadata` bug (Elasticsearch's 10,000 cap). */
  metadataFilterCap = Number.POSITIVE_INFINITY;
  readonly calls = { upload: 0, setMetadata: 0, startParsing: 0, delete: 0 };

  /** Add a document directly (e.g. a leftover of an aborted run). */
  add(doc: Omit<FakeDocument, "id">): FakeDocument {
    const full = { ...doc, id: `doc-${++this.counter}` };
    this.docs.set(full.id, full);
    return full;
  }

  byMessageId(id: string): FakeDocument[] {
    return [...this.docs.values()].filter((d) => d.meta["message_id"] === id);
  }

  async upload(files: UploadFile[]): Promise<DocumentInfo[]> {
    const result: DocumentInfo[] = [];
    for (const f of files) {
      this.beforeUpload(f);
      this.calls.upload++;
      const doc = this.add({ name: f.name, content: new TextDecoder().decode(f.data), meta: {}, status: "UNSTART" });
      this.afterUpload(doc);
      result.push(info(doc));
    }
    return result;
  }

  async *documents(options: ListDocumentsOptions = {}): AsyncGenerator<DocumentInfo> {
    // Unpatched RAGFlow's bug: both metadata filters are built from the first
    // `metadataFilterCap` documents with metadata; the others look like
    // documents without metadata, and no `metadata=` filter finds them.
    const known = new Set<string>();
    for (const d of this.docs.values()) if (Object.keys(d.meta).length && known.size < this.metadataFilterCap) known.add(d.id);
    for (const d of [...this.docs.values()]) {
      if (options.withoutMetadata && known.has(d.id)) continue;
      if (options.status?.length && !options.status.includes(d.status as never)) continue;
      if (options.metadata && !(known.has(d.id) && matches(d.meta, options.metadata))) continue;
      yield info(d);
    }
  }

  async listDocuments(options: ListDocumentsOptions = {}): Promise<DocumentInfo[]> {
    const out: DocumentInfo[] = [];
    for await (const d of this.documents(options)) out.push(d);
    return out;
  }

  async countDocuments(options: Omit<ListDocumentsOptions, "pageSize"> = {}): Promise<number> {
    return (await this.listDocuments(options)).length;
  }

  async setMetadata(documentId: string, metaFields: MetaFields): Promise<void> {
    this.calls.setMetadata++;
    this.beforeSetMetadata(documentId);
    const d = this.docs.get(documentId);
    if (!d) throw new Error(`no document ${documentId}`);
    d.meta = structuredClone(metaFields);
  }

  async startParsing(documentIds: string[]): Promise<void> {
    this.calls.startParsing++;
    this.beforeStartParsing(documentIds);
    for (const id of documentIds) {
      const d = this.docs.get(id);
      if (d) d.status = "COMPLETED";
    }
  }

  async deleteDocuments(documentIds: string[]): Promise<void> {
    this.calls.delete++;
    this.beforeDelete(documentIds);
    for (const id of documentIds) this.docs.delete(id);
  }
}

/** RAGFlow semantics: values of one key OR-ed, keys AND-ed, exact match on scalars and list elements. */
function matches(meta: MetaFields, filter: Record<string, string[]>): boolean {
  return Object.entries(filter).every(([key, wanted]) => {
    const v = meta[key];
    const values = v === undefined ? [] : (Array.isArray(v) ? v : [v]).map(String);
    return values.some((x) => wanted.includes(x));
  });
}

function info(d: FakeDocument): DocumentInfo {
  return {
    id: d.id,
    name: d.name,
    size: d.content.length,
    chunkCount: d.status === "COMPLETED" ? 1 : 0,
    status: d.status,
    progress: undefined,
    progressMessage: undefined,
    metaFields: structuredClone(d.meta),
  };
}
