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
export type DatasetPort = Pick<Dataset, "id" | "upload" | "documents" | "listDocuments" | "setMetadata" | "startParsing" | "deleteDocuments">;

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

export interface RepairReport {
  /** Documents without metadata (half-finished uploads), deleted. */
  deleted: DocumentInfo[];
  /** Documents whose parsing was never started, now started. */
  parsingStarted: DocumentInfo[];
}

/**
 * Clean up after an aborted run. With `dryRun`, only report what would be done.
 */
export async function repairDataset(dataset: DatasetPort, options: { dryRun: boolean }): Promise<RepairReport> {
  const deleted = await dataset.listDocuments({ withoutMetadata: true });
  if (!options.dryRun) await dataset.deleteDocuments(deleted.map((d) => d.id));
  const deletedIds = new Set(deleted.map((d) => d.id));
  const parsingStarted = (await dataset.listDocuments({ status: ["UNSTART"] })).filter((d) => !deletedIds.has(d.id));
  if (!options.dryRun && parsingStarted.length) await dataset.startParsing(parsingStarted.map((d) => d.id));
  return { deleted, parsingStarted };
}
