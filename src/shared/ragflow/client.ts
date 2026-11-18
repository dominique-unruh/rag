/**
 * Typed client for the parts of the RAGFlow v1 API the feeders use.
 *
 * Shape: {@link Ragflow} handles account-level things (datasets, retrieval);
 * {@link Ragflow.dataset} returns a {@link Dataset} handle for everything that
 * happens inside one dataset (documents, metadata, parsing). Responses are
 * validated with zod, keeping only the fields we rely on, so a server-side
 * change surfaces as a clear error instead of `undefined` deep inside a feeder.
 *
 * Verified against RAGFlow v1.0.0 (see PLAN.md §7 and §11 for the quirks).
 */
import { z } from "zod";
import { RagflowError, RagflowHttp, type HttpOptions, type Query } from "./http.ts";
import { MAX_DOCUMENT_NAME, nameLength } from "./names.ts";
import { neutraliseRemoteImages, remoteImageFormat } from "./remote-images.ts";

/** A metadata value: string, number, or a list of those (RAGFlow rejects booleans and nesting). */
export type MetaScalar = string | number;
export type MetaValue = MetaScalar | MetaScalar[];
export type MetaFields = Record<string, MetaValue>;

/**
 * A document's ingestion status. "UNSTART" means parsing was never requested.
 * The other values come from RAGFlow's ingestion pipeline.
 */
export const INGESTION_STATUSES = [
  "UNSTART", "CREATED", "SCHEDULED", "RUNNING", "STOPPING", "STOPPED", "COMPLETED", "FAILED",
] as const;
export type IngestionStatus = (typeof INGESTION_STATUSES)[number];

const metaFieldsSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.array(z.union([z.string(), z.number()]))]),
);

const datasetSchema = z.object({
  id: z.string(),
  name: z.string(),
  document_count: z.number().optional(),
  chunk_count: z.number().optional(),
  parser_id: z.string().optional(),
});

const documentSchema = z.object({
  id: z.string(),
  name: z.string(),
  size: z.number().optional(),
  chunk_count: z.number().nullish(),
  ingestion_status: z.string().optional(),
  progress: z.number().optional(),
  progress_msg: z.string().optional(),
  meta_fields: metaFieldsSchema.nullish(),
});

const documentPageSchema = z.object({ docs: z.array(documentSchema), total: z.number() });

const chunkSchema = z.object({
  id: z.string(),
  content: z.string(),
  document_id: z.string(),
  document_keyword: z.string().optional(),
  dataset_id: z.string().optional(),
  similarity: z.number().optional(),
});

const retrievalSchema = z.object({ chunks: z.array(chunkSchema), total: z.number() });

const chunkPageSchema = z.object({
  chunks: z.array(z.object({ id: z.string(), content: z.string() })),
  total: z.number(),
});

/** One chunk of a parsed document. */
export interface DocumentChunk {
  id: string;
  content: string;
}

export interface DatasetInfo {
  id: string;
  name: string;
  documentCount: number;
  chunkCount: number;
  /** Chunking method ("naive", …). */
  chunkMethod: string | undefined;
}

export interface DocumentInfo {
  id: string;
  name: string;
  size: number | undefined;
  chunkCount: number;
  status: string;
  /** Parsing progress 0..1 (-1 on failure), as reported by RAGFlow. */
  progress: number | undefined;
  progressMessage: string | undefined;
  /** Metadata; only present in list responses (empty object if none is set). */
  metaFields: MetaFields;
}

export interface UploadFile {
  /** Document name in RAGFlow; its extension selects the parser (≤ 255 chars, no `"`; see names.ts). */
  name: string;
  data: Uint8Array;
  contentType?: string;
}

export interface CreateDatasetOptions {
  name: string;
  /** Chunking method / parser id; defaults to "naive" (RAGFlow's general parser). */
  chunkMethod?: string;
  /** Extra parser settings (chunk size, vision enhancement, …), passed through as-is. */
  parserConfig?: Record<string, unknown>;
}

export interface ListDocumentsOptions {
  /**
   * Exact-match metadata filter: values for one key are OR-ed, keys are AND-ed.
   * Example: `{message_id: ["<a@x>", "<b@x>"]}`.
   */
  metadata?: Record<string, string[]>;
  /** Only documents that have no metadata at all. */
  withoutMetadata?: boolean;
  status?: IngestionStatus[];
  pageSize?: number;
}

export interface RetrieveOptions {
  question: string;
  datasetIds: string[];
  topK?: number;
  /** Retrieval-side metadata condition (RAGFlow's `metadata_condition` body field). */
  metadataCondition?: {
    logic?: "and" | "or";
    conditions: { name: string; comparison_operator: string; value?: MetaScalar }[];
  };
}

export interface RetrievedChunk {
  id: string;
  content: string;
  documentId: string;
  documentName: string | undefined;
  similarity: number | undefined;
}

/** Account-level entry point. */
export class Ragflow {
  private readonly http: RagflowHttp;

  constructor(options: HttpOptions | RagflowHttp) {
    this.http = options instanceof RagflowHttp ? options : new RagflowHttp(options);
  }

  /** All datasets the API key's account can see (own and team-shared). */
  async listDatasets(): Promise<DatasetInfo[]> {
    const result: DatasetInfo[] = [];
    const pageSize = 100;
    for (let page = 1; ; page++) {
      const data = z.array(datasetSchema).parse(
        await this.http.request("GET", "/datasets", { page, page_size: pageSize }),
      );
      result.push(...data.map(toDatasetInfo));
      if (data.length < pageSize) return result;
    }
  }

  /**
   * The dataset with exactly this name, or undefined. Throws if the name is
   * ambiguous, because writing into the wrong one of two datasets is worse
   * than stopping.
   */
  async findDataset(name: string): Promise<DatasetInfo | undefined> {
    const matches = (await this.listDatasets()).filter((d) => d.name === name);
    if (matches.length > 1) {
      throw new Error(`more than one dataset is named "${name}" (${matches.map((d) => d.id).join(", ")})`);
    }
    return matches[0];
  }

  async createDataset(options: CreateDatasetOptions): Promise<DatasetInfo> {
    const body: Record<string, unknown> = {
      name: options.name,
      // v1.0.0 requires both: parse_type 1 = built-in parser, parser_id = which one.
      parse_type: 1,
      parser_id: options.chunkMethod ?? "naive",
    };
    if (options.parserConfig) body["parser_config"] = options.parserConfig;
    return toDatasetInfo(datasetSchema.parse(await this.http.request("POST", "/datasets", undefined, { json: body })));
  }

  /** Delete datasets with all their documents. */
  async deleteDatasets(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.http.request("DELETE", "/datasets", undefined, { json: { ids } });
  }

  /** Handle for operations inside one dataset. Does not contact the server. */
  dataset(id: string): Dataset {
    return new Dataset(this.http, id);
  }

  /** Retrieve chunks for a question (the same search the chat uses). */
  async retrieve(options: RetrieveOptions): Promise<RetrievedChunk[]> {
    const body: Record<string, unknown> = {
      question: options.question,
      dataset_ids: options.datasetIds,
      top_k: options.topK ?? 30,
    };
    if (options.metadataCondition) body["metadata_condition"] = options.metadataCondition;
    const data = retrievalSchema.parse(await this.http.request("POST", "/retrieval", undefined, { json: body }));
    return data.chunks.map((c) => ({
      id: c.id,
      content: c.content,
      documentId: c.document_id,
      documentName: c.document_keyword,
      similarity: c.similarity,
    }));
  }
}

/** Operations inside one dataset. */
export class Dataset {
  constructor(
    private readonly http: RagflowHttp,
    readonly id: string,
  ) {}

  /**
   * Upload files as new documents. Parsing is not started (see {@link startParsing}),
   * and metadata cannot be sent with the upload (see {@link setMetadata}).
   * Returns the created documents in upload order.
   *
   * HTML and Markdown files (by extension) always pass through
   * {@link neutraliseRemoteImages} first: RAGFlow would otherwise download
   * their remote images (tracking pixels). There is deliberately no way around
   * this, so no caller can forget it.
   */
  async upload(files: UploadFile[]): Promise<DocumentInfo[]> {
    if (files.length === 0) return [];
    const form = new FormData();
    for (const f of files) {
      // Fail here with the real reason instead of RAGFlow's puzzling "at most 255
      // characters" for a name that grows only in transit (see names.ts).
      if (/["\r\n]/.test(f.name)) throw new Error(`document name contains " or a line break, which RAGFlow would store escaped: ${f.name}`);
      if (nameLength(f.name) > MAX_DOCUMENT_NAME) throw new Error(`document name longer than ${MAX_DOCUMENT_NAME} characters: ${f.name}`);
      const format = remoteImageFormat(f.name);
      // The copy into a fresh Uint8Array gives Blob the ArrayBuffer-backed view it
      // needs and decouples the request from later changes to the caller's buffer.
      const data = format ? neutraliseRemoteImages(f.data, format).data : f.data;
      form.append("file", new Blob([new Uint8Array(data)], { type: f.contentType ?? "application/octet-stream" }), f.name);
    }
    const data = z.array(documentSchema).parse(
      await this.http.request("POST", `/datasets/${this.id}/documents`, undefined, { form }),
    );
    return data.map(toDocumentInfo);
  }

  /** Iterate over documents page by page (newest first). */
  async *documents(options: ListDocumentsOptions = {}): AsyncGenerator<DocumentInfo> {
    const pageSize = options.pageSize ?? 100;
    const base: Query = {};
    if (options.metadata) base["metadata"] = JSON.stringify(options.metadata);
    if (options.withoutMetadata) base["return_empty_metadata"] = "true";
    // Several statuses are sent as repeated `run=` parameters.
    if (options.status?.length) base["run"] = [...options.status];
    for (let page = 1; ; page++) {
      const data = documentPageSchema.parse(
        await this.http.request("GET", `/datasets/${this.id}/documents`, { ...base, page, page_size: pageSize }),
      );
      for (const d of data.docs) yield toDocumentInfo(d);
      if (data.docs.length < pageSize || page * pageSize >= data.total) return;
    }
  }

  /** Number of documents matching the filters, without listing them. */
  async countDocuments(options: Omit<ListDocumentsOptions, "pageSize"> = {}): Promise<number> {
    const query: Query = { page: 1, page_size: 1 };
    if (options.metadata) query["metadata"] = JSON.stringify(options.metadata);
    if (options.withoutMetadata) query["return_empty_metadata"] = "true";
    if (options.status?.length) query["run"] = [...options.status];
    return documentPageSchema.parse(await this.http.request("GET", `/datasets/${this.id}/documents`, query)).total;
  }

  /** All documents matching the options, collected into an array. */
  async listDocuments(options: ListDocumentsOptions = {}): Promise<DocumentInfo[]> {
    const result: DocumentInfo[] = [];
    for await (const d of this.documents(options)) result.push(d);
    return result;
  }

  /** One document by id, or undefined if this dataset has no such document. */
  async getDocument(documentId: string): Promise<DocumentInfo | undefined> {
    try {
      const data = documentPageSchema.parse(
        await this.http.request("GET", `/datasets/${this.id}/documents`, { id: documentId, page: 1, page_size: 1 }),
      );
      return data.docs[0] && toDocumentInfo(data.docs[0]);
    } catch (err) {
      // v1.0.0 answers an unknown id (or one from another dataset) with code 102, "you don't own the document".
      if (err instanceof RagflowError && err.code === 102) return undefined;
      throw err;
    }
  }

  /** The document's file exactly as stored in RAGFlow (what was uploaded). */
  async download(documentId: string): Promise<Uint8Array> {
    return this.http.download(`/datasets/${this.id}/documents/${documentId}`);
  }

  /** The chunks parsing produced for a document, in RAGFlow's order (empty before parsing). */
  async *chunks(documentId: string, pageSize = 100): AsyncGenerator<DocumentChunk> {
    for (let page = 1; ; page++) {
      const data = chunkPageSchema.parse(
        await this.http.request("GET", `/datasets/${this.id}/documents/${documentId}/chunks`, { page, page_size: pageSize }),
      );
      for (const c of data.chunks) yield { id: c.id, content: c.content };
      if (data.chunks.length < pageSize || page * pageSize >= data.total) return;
    }
  }

  /**
   * Replace a document's metadata completely (keys not given are removed).
   * Only the metadata index is written; nothing is re-parsed or re-embedded.
   */
  async setMetadata(documentId: string, metaFields: MetaFields): Promise<void> {
    await this.http.request("PATCH", `/datasets/${this.id}/documents/${documentId}`, undefined, {
      json: { meta_fields: metaFields },
    });
  }

  /** Queue documents for parsing (chunking + embedding). Returns immediately. */
  async startParsing(documentIds: string[]): Promise<void> {
    if (documentIds.length === 0) return;
    await this.http.request("POST", `/datasets/${this.id}/chunks`, undefined, {
      json: { document_ids: documentIds },
    });
  }

  async deleteDocuments(documentIds: string[]): Promise<void> {
    if (documentIds.length === 0) return;
    await this.http.request("DELETE", `/datasets/${this.id}/documents`, undefined, {
      json: { ids: documentIds },
    });
  }
}

function toDatasetInfo(d: z.output<typeof datasetSchema>): DatasetInfo {
  return {
    id: d.id,
    name: d.name,
    documentCount: d.document_count ?? 0,
    chunkCount: d.chunk_count ?? 0,
    chunkMethod: d.parser_id,
  };
}

function toDocumentInfo(d: z.output<typeof documentSchema>): DocumentInfo {
  return {
    id: d.id,
    name: d.name,
    size: d.size,
    chunkCount: d.chunk_count ?? 0,
    status: d.ingestion_status ?? "UNSTART",
    progress: d.progress,
    progressMessage: d.progress_msg,
    metaFields: d.meta_fields ?? {},
  };
}
