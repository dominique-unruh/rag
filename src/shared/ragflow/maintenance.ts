/**
 * Dataset-level housekeeping shared by all feeder commands.
 *
 * Convention for every dataset a feeder owns: **every document gets metadata
 * right after its upload.** RAGFlow's upload takes no metadata, so uploading a
 * document is three calls (upload, set metadata, start parsing) and an aborted
 * run can leave a document without metadata or never parsed. The repair step
 * cleans that up at the start of every run.
 */
import type { DatasetInfo, Dataset, DocumentInfo, Ragflow } from "./client.ts";

/** The operations of a dataset the feeders use; {@link Dataset} implements it, tests fake it. */
export type DatasetPort = Pick<
  Dataset,
  "id" | "upload" | "documents" | "listDocuments" | "countDocuments" | "setMetadata" | "startParsing" | "deleteDocuments"
>;

export interface OpenDatasetOptions {
  name: string;
  /** Create the dataset if it does not exist. */
  create: boolean;
  /** Parser settings for a newly created dataset (e.g. vision enhancement). */
  parserConfig?: Record<string, unknown>;
}

/** Find a dataset by name (in the API key owner's account), creating it if allowed. */
export async function openDataset(ragflow: Ragflow, options: OpenDatasetOptions): Promise<{ dataset: Dataset; info: DatasetInfo; created: boolean }> {
  const existing = await ragflow.findDataset(options.name);
  if (existing) return { dataset: ragflow.dataset(existing.id), info: existing, created: false };
  if (!options.create) {
    throw new Error(`dataset "${options.name}" does not exist (use --create to create it)`);
  }
  const info = await ragflow.createDataset({
    name: options.name,
    ...(options.parserConfig ? { parserConfig: options.parserConfig } : {}),
  });
  return { dataset: ragflow.dataset(info.id), info, created: true };
}

/** RAGFlow's parser component id in the built-in general pipeline (v1.0.0). */
const GENERAL_PARSER_COMPONENT = "Parser:HipSignsRhyme";

/** Parser config that turns on image descriptions by the account's default vision model. */
export function visionParserConfig(): Record<string, unknown> {
  return { [GENERAL_PARSER_COMPONENT]: { enable_vision_enhancement: true } };
}

/**
 * Documents that really have no metadata.
 *
 * RAGFlow's own filter for this (`return_empty_metadata`) is wrong on big
 * datasets: in a dataset with 14,124 documents it reported 4,124 without
 * metadata, i.e. it only knew 10,000 with metadata, which is Elasticsearch's
 * default result window. Deleting its answer would destroy good documents.
 * The `meta_fields` returned with each listed document are looked up for that
 * page only (so presumably right); the filter's answer is checked against them.
 */
export async function findDocumentsWithoutMetadata(dataset: Pick<DatasetPort, "listDocuments">): Promise<DocumentInfo[]> {
  const candidates = await dataset.listDocuments({ withoutMetadata: true });
  return candidates.filter((d) => Object.keys(d.metaFields).length === 0);
}

/**
 * Delete documents a few at a time. RAGFlow deletes each document's chunks
 * from the search index inside the request, so one big request can outlast
 * the HTTP timeout on a busy server. Stops at the first failure (a timeout may
 * still have deleted that batch server-side) and reports what is known done.
 */
export async function deleteInBatches<D extends { id: string }>(
  dataset: Pick<DatasetPort, "deleteDocuments">,
  docs: D[],
  batchSize = 20,
): Promise<{ deleted: D[]; error?: string }> {
  const deleted: D[] = [];
  for (let i = 0; i < docs.length; i += batchSize) {
    const batch = docs.slice(i, i + batchSize);
    try {
      await dataset.deleteDocuments(batch.map((d) => d.id));
    } catch (err) {
      return { deleted, error: (err as Error).message };
    }
    deleted.push(...batch);
  }
  return { deleted };
}

export interface RepairOptions {
  dryRun: boolean;
  /**
   * Delete no half-finished uploads at all if there are more than this many.
   * An aborted run leaves only a handful; many more means something else is
   * wrong (e.g. metadata lost on the server), and deleting would be the worst
   * reaction. Default: no limit.
   */
  maxDeletions?: number;
  /** Documents per delete request (big deletes can take minutes on a busy server). Default 20. */
  batchSize?: number;
}

export interface RepairReport {
  /** Documents without metadata (half-finished uploads), deleted. */
  deleted: DocumentInfo[];
  /** Half-finished uploads left alone because there were more than `maxDeletions`. */
  withheld: number;
  /** Documents whose parsing was never started, now started. */
  parsingStarted: DocumentInfo[];
  /**
   * Repair requests that failed. Not fatal: leftovers do not disturb a sync
   * (a document without metadata is invisible to it), and the next run tries again.
   */
  errors: string[];
}

/**
 * Clean up after an aborted run. With `dryRun`, only report what would be done.
 */
export async function repairDataset(dataset: DatasetPort, options: RepairOptions): Promise<RepairReport> {
  const report: RepairReport = { deleted: [], withheld: 0, parsingStarted: [], errors: [] };
  const orphans = await findDocumentsWithoutMetadata(dataset);
  const orphanIds = new Set(orphans.map((d) => d.id));
  if (options.maxDeletions !== undefined && orphans.length > options.maxDeletions) {
    report.withheld = orphans.length;
  } else if (options.dryRun) {
    report.deleted = orphans;
  } else {
    const result = await deleteInBatches(dataset, orphans, options.batchSize);
    report.deleted = result.deleted;
    if (result.error) report.errors.push(`deleting half-finished uploads: ${result.error}`);
  }
  const unstarted = (await dataset.listDocuments({ status: ["UNSTART"] })).filter((d) => !orphanIds.has(d.id));
  if (unstarted.length && !options.dryRun) {
    try {
      await dataset.startParsing(unstarted.map((d) => d.id));
    } catch (err) {
      report.errors.push(`starting parsing: ${(err as Error).message}`);
      return report;
    }
  }
  report.parsingStarted = unstarted;
  return report;
}
