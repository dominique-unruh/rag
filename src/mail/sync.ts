/**
 * `mail sync` for one dataset (PLAN.md §6.5).
 *
 * RAGFlow is the source of truth for which mails are indexed (every document
 * carries its `message_id` in metadata); the only local state is the cursor.
 * A run goes through these phases:
 *
 *  1. **Repair**: delete half-finished uploads, start never-started parsing.
 *  2. **Cursor**: incremental runs load it (missing → run as full sync).
 *  3. **Discovery**: list the dataset's IMAP folders. Incremental: only UIDs
 *     above the cursor (whole folder if new or UIDVALIDITY changed). Full:
 *     everything. Mails are grouped by Message-ID (one document per mail,
 *     even if it is in several folders or accounts).
 *  4. **Compare** with RAGFlow: which Message-IDs exist already, and whether
 *     each mail's parent is known (in RAGFlow or on the server), which decides
 *     quote trimming independently of processing order.
 *  5. **Process** each mail with `parallelism` workers: existing → update
 *     location metadata if it changed; new → fetch, render, upload, set
 *     metadata, start parsing. A graceful stop finishes the mails in flight.
 *  6. **Delete** (full sync only, and only if every folder was listed and the
 *     run was not stopped): documents whose mail is gone, duplicates, and
 *     documents the feeder does not recognise. Large deletions need an
 *     explicit flag, so a mistake in the folder rules cannot empty a dataset.
 *  7. **Cursor**: advance each folder to the highest UID below which every
 *     mail is finished, and save (not in a dry run).
 */
import type { Logger } from "../shared/log.ts";
import { runPool } from "../shared/pool.ts";
import type { DocumentInfo, MetaFields } from "../shared/ragflow/index.ts";
import { type DatasetPort, type RepairReport, repairDataset } from "../shared/ragflow/maintenance.ts";
import type { StopSignal } from "../shared/stop.ts";
import type { DatasetConfig, MailConfig } from "./config.ts";
import { Cursor, FolderProgress } from "./cursor.ts";
import { selectFolders } from "./folders.ts";
import { type MailLocation, locationMeta, renderMail } from "./render.ts";
import type { SessionPool } from "./sessions.ts";

export type SyncMode = "incremental" | "full";

export interface SyncOptions {
  /** Dataset key in the config (`mail.datasets.<key>`). */
  datasetKey: string;
  config: MailConfig;
  mode: SyncMode;
  dryRun: boolean;
  cursorFile: string;
  parallelism: number;
  /** Upload at most this many new mails (others stay for the next run). */
  limit?: number;
  /** Allow a full sync to delete more than the safety threshold. */
  allowLargeDeletion?: boolean;
  /** Override the deletion safety threshold (mainly for tests). */
  deletionSafety?: { count: number; share: number };
}

export interface SyncDeps {
  dataset: DatasetPort;
  sessions: SessionPool;
  stop: StopSignal;
  log: Logger;
}

export interface SyncReport {
  mode: SyncMode;
  dryRun: boolean;
  repair: RepairReport;
  /** Mails found on the server in this run's listing (full: all; incremental: new). */
  listed: number;
  uploaded: string[];
  updated: string[];
  deleted: string[];
  /** Deletions held back by the safety threshold. */
  deletionsWithheld: number;
  failed: { what: string; error: string }[];
  skippedByLimit: number;
  stopped: boolean;
  /** Folders that could not be listed (errors already logged). */
  discoveryErrors: number;
}

/** One mail as seen on the server: where it is and what its headers say. */
interface Sighting {
  account: string;
  folderPath: string;
  folderName: string;
  uid: number;
  flags: string[];
}

/** All sightings of one mail (same Message-ID) in this run. */
interface Group {
  /** Message-ID, or undefined for mails without one (identity needs the raw bytes). */
  messageId: string | undefined;
  inReplyTo: string[];
  sightings: Sighting[];
}

/** Deleting more than this many documents, and more than this share, needs --allow-large-deletion. */
const DELETION_SAFETY = { count: 50, share: 0.1 };

/** How many Message-IDs to look up per RAGFlow request. */
const LOOKUP_BATCH = 50;

export async function syncDataset(options: SyncOptions, deps: SyncDeps): Promise<SyncReport> {
  const { config, datasetKey, dryRun } = options;
  const ds = config.datasets[datasetKey];
  if (!ds) throw new Error(`unknown dataset "${datasetKey}"`);
  const { dataset, log } = deps;

  const report: SyncReport = {
    mode: options.mode,
    dryRun,
    repair: { deleted: [], parsingStarted: [] },
    listed: 0,
    uploaded: [],
    updated: [],
    deleted: [],
    deletionsWithheld: 0,
    failed: [],
    skippedByLimit: 0,
    stopped: false,
    discoveryErrors: 0,
  };

  // 1. Repair.
  report.repair = await repairDataset(dataset, { dryRun });

  // 2. Cursor.
  let previous: Cursor | undefined;
  if (options.mode === "incremental") {
    previous = Cursor.load(options.cursorFile, datasetKey);
    if (!previous) {
      log.info(`[${datasetKey}] no cursor file (${options.cursorFile}): running a full sync`);
      report.mode = "full";
    }
  }
  const mode = report.mode;
  const next = mode === "incremental" && previous ? previous : Cursor.empty(options.cursorFile, datasetKey);

  // 3. Discovery.
  const groups = new Map<string, Group>();
  const progress = new Map<string, { account: string; path: string; uidValidity: string; tracker: FolderProgress }>();
  const listedFolders = new Set<string>();
  for (const source of ds.sources) {
    const account = config.accounts[source.account];
    if (!account) throw new Error(`unknown account "${source.account}"`);
    try {
      await deps.sessions.with(source.account, async (session) => {
        for (const folder of selectFolders(await session.listFolders(), source, account)) {
          const key = `${source.account}\u0000${folder.path}`;
          if (listedFolders.has(key)) continue; // selected by two sources of the same account
          listedFolders.add(key);
          const state = await session.openFolder(folder.path);
          const known = previous?.get(source.account, folder.path);
          const after = mode === "incremental" && known && known.uidValidity === state.uidValidity ? known.lastUid : 0;
          const messages = await session.listMessages(folder.path, after);
          progress.set(key, {
            account: source.account,
            path: folder.path,
            uidValidity: state.uidValidity,
            tracker: new FolderProgress(after, messages.map((m) => m.uid)),
          });
          log.verbose(`[${datasetKey}] ${source.account}/${folder.name}: ${messages.length} ${after ? `new (after UID ${after})` : messages.length === 1 ? "mail" : "mails"}`);
          for (const m of messages) {
            const sighting = { account: source.account, folderPath: folder.path, folderName: folder.name, uid: m.uid, flags: m.flags };
            const groupKey = m.messageId ?? `\u0000${key}\u0000${m.uid}`;
            const group = groups.get(groupKey) ?? { messageId: m.messageId, inReplyTo: m.inReplyTo, sightings: [] };
            group.sightings.push(sighting);
            groups.set(groupKey, group);
            report.listed++;
          }
        }
      });
    } catch (err) {
      report.discoveryErrors++;
      log.error(`[${datasetKey}] cannot list account "${source.account}": ${(err as Error).message}`);
    }
  }
  const serverIds = new Set([...groups.values()].flatMap((g) => (g.messageId ? [g.messageId] : [])));

  // 4. Compare with RAGFlow.
  const existing = new Map<string, DocumentInfo>();
  let allDocuments: DocumentInfo[] = [];
  if (mode === "full") {
    allDocuments = await dataset.listDocuments();
    for (const d of allDocuments) {
      const id = d.metaFields["message_id"];
      if (d.metaFields["kind"] === "mail" && typeof id === "string" && !existing.has(id)) existing.set(id, d);
    }
  } else {
    const wanted = new Set<string>(serverIds);
    for (const g of groups.values()) if (g.inReplyTo[0]) wanted.add(g.inReplyTo[0]);
    for (const d of await lookup(dataset, [...wanted])) {
      const id = d.metaFields["message_id"];
      if (typeof id === "string" && !existing.has(id)) existing.set(id, d);
    }
  }
  const parentKnown = (g: Group) => {
    const parent = g.inReplyTo[0];
    return parent !== undefined && (serverIds.has(parent) || existing.has(parent));
  };

  // 5. Process.
  let uploadSlots = options.limit ?? Number.POSITIVE_INFINITY;
  const finish = (g: Group) => {
    for (const s of g.sightings) progress.get(`${s.account}\u0000${s.folderPath}`)?.tracker.finish(s.uid);
  };
  const pool = await runPool(
    groups.values(),
    async (group) => {
      const where = describe(group);
      const doc = group.messageId ? existing.get(group.messageId) : undefined;
      if (doc) {
        const meta = updatedMeta(doc.metaFields, group.sightings, mode === "full");
        if (meta) {
          if (!dryRun) await dataset.setMetadata(doc.id, meta);
          report.updated.push(doc.name);
          log.verbose(`[${datasetKey}] update ${doc.name}`);
        }
        finish(group);
        return;
      }
      if (uploadSlots <= 0) {
        report.skippedByLimit++;
        return;
      }
      uploadSlots--;
      const first = group.sightings[0];
      if (!first) return;
      if (dryRun && group.messageId) {
        report.uploaded.push(where);
        return;
      }
      const raw = await deps.sessions.with(first.account, (s) => s.fetchRaw(first.folderPath, first.uid));
      if (!raw) {
        // Deleted on the server since the listing; nothing to index.
        finish(group);
        return;
      }
      const rendered = await renderMail(raw, {
        locations: group.sightings.map((s): MailLocation => ({ account: s.account, folder: s.folderName })),
        flags: group.sightings.flatMap((s) => s.flags),
        mailLinkBase: config.mail_link_base,
        quotes: ds.quotes,
        parentKnown: parentKnown(group),
        body: bodyOptions(ds),
      });
      if (!group.messageId) {
        // Identity of a mail without Message-ID comes from its content hash.
        const id = rendered.mail.messageId;
        const known = mode === "full" ? existing.get(id) : (await lookup(dataset, [id]))[0];
        if (known) {
          serverIds.add(id);
          const meta = updatedMeta(known.metaFields, group.sightings, mode === "full");
          if (meta && !dryRun) await dataset.setMetadata(known.id, meta);
          if (meta) report.updated.push(known.name);
          finish(group);
          return;
        }
        serverIds.add(id);
        if (dryRun) {
          report.uploaded.push(where);
          return;
        }
      }
      await uploadMail(dataset, rendered.name, rendered.content, rendered.metaFields);
      report.uploaded.push(rendered.name);
      log.verbose(`[${datasetKey}] upload ${rendered.name}`);
      finish(group);
    },
    {
      parallelism: options.parallelism,
      stop: deps.stop,
      onError: (group, err) => {
        report.failed.push({ what: describe(group), error: (err as Error).message ?? String(err) });
        log.error(`[${datasetKey}] ${describe(group)}: ${(err as Error).message ?? String(err)}`);
      },
    },
  );
  report.stopped = pool.stopped;

  // 6. Delete (full sync only, and only on complete information).
  if (mode === "full" && !report.stopped && report.discoveryErrors === 0) {
    const keep = new Set<string>();
    const doomed: DocumentInfo[] = [];
    for (const d of allDocuments) {
      const id = d.metaFields["message_id"];
      const isMail = d.metaFields["kind"] === "mail" && typeof id === "string";
      if (isMail && serverIds.has(id) && !keep.has(id)) keep.add(id);
      else doomed.push(d);
    }
    const safety = options.deletionSafety ?? DELETION_SAFETY;
    const limit = Math.max(safety.count, Math.floor(allDocuments.length * safety.share));
    if (doomed.length > limit && !options.allowLargeDeletion) {
      report.deletionsWithheld = doomed.length;
      log.warn(
        `[${datasetKey}] ${doomed.length} of ${allDocuments.length} documents would be deleted; that is above the safety limit (${limit}). ` +
          `Check the folder rules, then re-run with --allow-large-deletion if this is intended.`,
      );
    } else if (doomed.length) {
      if (!dryRun) await dataset.deleteDocuments(doomed.map((d) => d.id));
      report.deleted = doomed.map((d) => d.name);
    }
  }

  // 7. Cursor.
  for (const p of progress.values()) next.set(p.account, p.path, { uidValidity: p.uidValidity, lastUid: p.tracker.safeUid });
  if (!dryRun) next.save();
  return report;
}

/** Upload one rendered mail completely, or leave nothing behind. */
async function uploadMail(dataset: DatasetPort, name: string, content: string, meta: MetaFields): Promise<void> {
  const [doc] = await dataset.upload([{ name, data: new TextEncoder().encode(content), contentType: "text/markdown" }]);
  if (!doc) throw new Error("RAGFlow did not return the uploaded document");
  try {
    await dataset.setMetadata(doc.id, meta);
  } catch (err) {
    // Without metadata the document is an orphan; remove it now (the next
    // run's repair step would, too, if this fails as well).
    await dataset.deleteDocuments([doc.id]).catch(() => undefined);
    throw err;
  }
  // If this fails, the repair step of the next run starts the parsing.
  await dataset.startParsing([doc.id]);
}

/**
 * New metadata for an existing document if its locations or flags changed, else undefined.
 * Full sync: the sightings are all locations, so they replace the stored ones.
 * Incremental: only new locations were seen, so they are added.
 */
function updatedMeta(current: MetaFields, sightings: Sighting[], replace: boolean): MetaFields | undefined {
  const seen = locationMeta(
    sightings.map((s) => ({ account: s.account, folder: s.folderName })),
    sightings.flatMap((s) => s.flags),
  );
  const locationKeys = ["account", "folder", "flags"];
  // Everything except the location fields stays as it is.
  const next: MetaFields = Object.fromEntries(Object.entries(current).filter(([k]) => !locationKeys.includes(k)));
  let changed = false;
  for (const key of locationKeys) {
    const old = asList(current[key]);
    const fresh = asList(seen[key]);
    const value = replace ? fresh : [...new Set([...old, ...fresh])];
    if (!sameSet(old, value)) changed = true;
    if (value.length) next[key] = value;
  }
  return changed ? next : undefined;
}

function asList(v: MetaFields[string] | undefined): string[] {
  if (v === undefined) return [];
  return (Array.isArray(v) ? v : [v]).map(String);
}

function sameSet(a: string[], b: string[]): boolean {
  const sa = new Set(a);
  return sa.size === new Set(b).size && b.every((x) => sa.has(x));
}

/** Documents whose message_id is one of `ids` (batched exact-match lookups). */
async function lookup(dataset: DatasetPort, ids: string[]): Promise<DocumentInfo[]> {
  const found: DocumentInfo[] = [];
  for (let i = 0; i < ids.length; i += LOOKUP_BATCH) {
    found.push(...(await dataset.listDocuments({ metadata: { message_id: ids.slice(i, i + LOOKUP_BATCH) } })));
  }
  return found;
}

function bodyOptions(ds: DatasetConfig) {
  return { minImageBytes: ds.min_image_bytes, excerpt: ds.excerpt };
}

function describe(group: Group): string {
  const s = group.sightings[0];
  const where = s ? `${s.account}/${s.folderName} UID ${s.uid}` : "?";
  return group.messageId ? `${where} <${group.messageId}>` : where;
}
