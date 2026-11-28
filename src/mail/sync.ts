/**
 * `mail sync` for one dataset (PLAN.md §6.5).
 *
 * RAGFlow is the source of truth for which mails are indexed (every document
 * carries its `message_id` in metadata); the only local state is the cursor.
 * A run goes through these phases:
 *
 *  1. **Cursor**: incremental runs load it (missing → run as full sync).
 *  2. **Discovery**: list the dataset's IMAP folders. Incremental: only UIDs
 *     above the cursor (whole folder if new or UIDVALIDITY changed). Full:
 *     everything. Mails are grouped by Message-ID (one document per mail,
 *     even if it is in several folders or accounts).
 *  3. **RAGFlow**: find out which of these mails are indexed already. Full
 *     sync: list every document. Incremental: look up the Message-IDs by
 *     metadata filter (a few requests), unless RAGFlow's filters are
 *     unreliable (unpatched server, see indexed.ts) or there are very many.
 *     Then **repair**: delete half-finished uploads, start never-started parsing.
 *  4. **Compare**: which Message-IDs exist already, and whether each mail's
 *     parent is known (in RAGFlow or on the server), which decides quote
 *     trimming independently of processing order.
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
import { formatCount, formatDuration, remainingMs } from "../shared/progress.ts";
import { retry } from "../shared/retry.ts";
import { type DocumentInfo, isDocumentBusy, type MetaFields, RagflowError } from "../shared/ragflow/index.ts";
import { type DatasetPort, deleteInBatches, type RepairReport, repairDataset } from "../shared/ragflow/maintenance.ts";
import type { StopSignal } from "../shared/stop.ts";
import type { DatasetConfig, MailConfig } from "./config.ts";
import { Cursor, FolderProgress } from "./cursor.ts";
import { selectFolders } from "./folders.ts";
import { IndexedDocuments, listAllDocuments, metadataFiltersReliable } from "./indexed.ts";
import type { AttachmentOptions } from "./attachments.ts";
import { attachmentDocument, attachmentHash, type MailDocument, type MailLocation, locationMeta, renderMail } from "./render.ts";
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
  /** Override the waits between retries of metadata/parse requests (mainly for tests). */
  retryDelaysMs?: readonly number[];
  /** How often the cursor is saved during the run (default: every minute). */
  cursorSaveIntervalMs?: number;
  /** Look up at most this many Message-IDs by filter; above, list all documents (mainly for tests). */
  lookupLimit?: number;
  /** How many documents unpatched RAGFlow's metadata filters see (mainly for tests; see indexed.ts). */
  metadataFilterWindow?: number;
}

/**
 * Above this many Message-IDs to look up (40 requests), listing every
 * document is about as fast, so an incremental sync lists.
 */
const LOOKUP_LIMIT = 2000;

/** Saving the cursor during a run bounds what a hard abort costs: the next run re-lists from there. */
const CURSOR_SAVE_INTERVAL_MS = 60_000;

/** Waits before retrying a failed metadata or parse request. */
const RETRY_DELAYS_MS = [2_000, 10_000];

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
  /** Attachment documents uploaded (counted separately from mails). */
  attachmentsUploaded: string[];
  /** Attachments RAGFlow rejected in this run (remembered on the mail, retried by the next full sync). */
  attachmentsSkipped: { what: string; error: string }[];
  /** Attachments skipped earlier that this full sync retried (or would retry). */
  attachmentsRetried: number;
  updated: string[];
  deleted: string[];
  /** Deletions held back by the safety threshold. */
  deletionsWithheld: number;
  failed: { what: string; error: string }[];
  /** Location updates RAGFlow refused because the document was still being parsed (retried next run). */
  deferred: string[];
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

/**
 * Mail metadata listing attachments RAGFlow rejected, by `attachmentHash`
 * (not the full attachment_id: Message-IDs may contain `,;|`, where RAGFlow
 * splits list values).
 */
export const SKIPPED_KEY = "skipped_attachments";

/** The attachment hashes skipped for a mail document. */
export function skippedOf(doc: DocumentInfo): string[] {
  const v = doc.metaFields[SKIPPED_KEY];
  return v === undefined ? [] : (Array.isArray(v) ? v : [v]).map(String).filter(Boolean);
}

export async function syncDataset(options: SyncOptions, deps: SyncDeps): Promise<SyncReport> {
  try {
    return await runSync(options, deps);
  } finally {
    // Never leave a progress line behind for later output (e.g. an error message).
    deps.log.status(undefined);
  }
}

async function runSync(options: SyncOptions, deps: SyncDeps): Promise<SyncReport> {
  const { config, datasetKey, dryRun } = options;
  const ds = config.datasets[datasetKey];
  if (!ds) throw new Error(`unknown dataset "${datasetKey}"`);
  const { dataset, log } = deps;
  const uploadContext = { log, retryDelaysMs: options.retryDelaysMs ?? RETRY_DELAYS_MS };

  const report: SyncReport = {
    mode: options.mode,
    dryRun,
    repair: { deleted: [], withheld: 0, parsingStarted: [], errors: [] },
    listed: 0,
    uploaded: [],
    attachmentsUploaded: [],
    attachmentsSkipped: [],
    attachmentsRetried: 0,
    updated: [],
    deleted: [],
    deletionsWithheld: 0,
    failed: [],
    deferred: [],
    skippedByLimit: 0,
    stopped: false,
    discoveryErrors: 0,
  };

  const tag = `[${datasetKey}]`;

  // 1. Cursor.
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

  // 2. Discovery.
  const started = Date.now();
  log.info(`${tag} listing ${mode === "full" ? "all mails" : "new mails"} on the server…`);
  const groups = new Map<string, Group>();
  const progress = new Map<string, { account: string; path: string; uidValidity: string; tracker: FolderProgress }>();
  const listedFolders = new Set<string>();
  for (const source of ds.sources) {
    if (deps.stop.requested) break;
    const account = config.accounts[source.account];
    if (!account) throw new Error(`unknown account "${source.account}"`);
    try {
      await deps.sessions.with(source.account, async (session) => {
        for (const folder of selectFolders(await session.listFolders(), source, account)) {
          const key = `${source.account}\u0000${folder.path}`;
          if (listedFolders.has(key)) continue; // selected by two sources of the same account
          if (deps.stop.requested) break;
          listedFolders.add(key);
          log.status(`${tag} listing ${source.account}/${folder.name} (${listedFolders.size} folders, ${formatCount(report.listed)} mails so far)`);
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
  log.status(undefined);
  // Stopped while listing: nothing was changed yet, and the cursor stays as it is.
  if (deps.stop.requested) return { ...report, stopped: true };
  log.info(`${tag} ${formatCount(report.listed)} mails in ${listedFolders.size} folders listed (${formatDuration(Date.now() - started)})`);

  // 3. What RAGFlow has already, and repair.
  //
  // A full sync lists every document (it must see all of them to find
  // deletions). An incremental sync looks up just the mails it has seen (and
  // their parents) by metadata filter, which takes a few requests instead of
  // minutes, if RAGFlow's filters are reliable (unpatched RAGFlow's are not
  // beyond 10,000 documents, see indexed.ts) and the run has not seen so many
  // mails that listing everything is cheaper.
  const wanted = new Set(serverIds);
  for (const g of groups.values()) if (g.inReplyTo[0] !== undefined) wanted.add(g.inReplyTo[0]);
  const lookupLimit = options.lookupLimit ?? LOOKUP_LIMIT;
  let useLookups = mode === "incremental" && wanted.size <= lookupLimit;
  if (useLookups && !(await metadataFiltersReliable(dataset, options.metadataFilterWindow))) {
    log.warn(`${tag} RAGFlow's metadata filters miss documents in this dataset (RAGFlow without the metadata paging patch?); listing all documents instead`);
    useLookups = false;
  }
  let indexed: IndexedDocuments;
  let repairCandidates: DocumentInfo[];
  if (useLookups) {
    log.info(`${tag} looking up ${formatCount(wanted.size)} Message-IDs in RAGFlow…`);
    indexed = IndexedDocuments.byLookup(dataset);
    await indexed.load(wanted);
    // Leftovers of aborted runs: documents without metadata, documents never parsed.
    const [orphans, unstarted] = await Promise.all([dataset.listDocuments({ withoutMetadata: true }), dataset.listDocuments({ status: ["UNSTART"] })]);
    repairCandidates = [...new Map([...orphans, ...unstarted].map((d) => [d.id, d])).values()];
  } else {
    log.info(`${tag} listing documents in RAGFlow…`);
    const all = await listAllDocuments(dataset, deps.stop, (n, expected) =>
      log.status(`${tag} listing RAGFlow documents: ${formatCount(n)} of ${formatCount(expected)}`),
    );
    log.status(undefined);
    // Stopped while listing: nothing was changed yet, and the cursor stays as it is.
    if (!all) return { ...report, stopped: true };
    indexed = IndexedDocuments.fromListing(dataset, all);
    repairCandidates = all;
  }
  report.repair = await repairDataset(dataset, repairCandidates, {
    dryRun,
    ...(options.allowLargeDeletion ? {} : { maxDeletions: (options.deletionSafety ?? DELETION_SAFETY).count }),
  });
  // The deleted leftovers are gone (in a dry run: would be); the full sync's
  // deletion step must not count them again.
  indexed.remove(new Set(report.repair.deleted.map((d) => d.id)));
  if (report.repair.withheld) {
    log.warn(
      `[${datasetKey}] ${report.repair.withheld} documents have no metadata; an aborted run leaves only a few, so they are not deleted. ` +
        `Check them (mail show <id>), then re-run with --allow-large-deletion if they are leftovers.`,
    );
  }
  for (const e of report.repair.errors) log.warn(`[${datasetKey}] repair incomplete (continuing; the next run tries again): ${e}`);

  // 4. Compare with RAGFlow.
  /** The attachment documents of a mail. */
  const attachmentDocsOf = async (parentId: string): Promise<DocumentInfo[]> => indexed.attachmentsOf(parentId);
  /**
   * Apply a mail's location update to the mail document and its attachments.
   * Each attachment is checked on its own, not only when the mail changed: an
   * attachment can lag behind its mail (uploaded before attachments carried
   * `flags`, or a run aborted between the mail's and its attachments' update).
   */
  const updateLocations = async (doc: DocumentInfo, parentId: string, sightings: Sighting[]) => {
    const meta = updatedMeta(doc.metaFields, sightings, mode === "full");
    const attUpdates = (await attachmentDocsOf(parentId)).flatMap((att) => {
      const attMeta = updatedMeta(att.metaFields, sightings, mode === "full");
      return attMeta ? [{ id: att.id, meta: attMeta }] : [];
    });
    if (!meta && !attUpdates.length) return;
    if (!dryRun) {
      if (meta) await dataset.setMetadata(doc.id, meta);
      for (const u of attUpdates) await dataset.setMetadata(u.id, u.meta);
    }
    report.updated.push(doc.name);
    log.verbose(`[${datasetKey}] update ${doc.name}`);
  };
  const parentKnown = (g: Group) => {
    const parent = g.inReplyTo[0];
    return parent !== undefined && (serverIds.has(parent) || indexed.mail(parent) !== undefined);
  };

  /** Render a mail the way this dataset is configured. */
  const render = (raw: Uint8Array, group: Group) =>
    renderMail(raw, {
      locations: group.sightings.map((s): MailLocation => ({ account: s.account, folder: s.folderName })),
      flags: group.sightings.flatMap((s) => s.flags),
      mailLinkBase: config.mail_link_base,
      quotes: ds.quotes,
      parentKnown: parentKnown(group),
      body: bodyOptions(ds),
      attachments: attachmentOptions(ds),
    });

  /**
   * Upload a mail's attachment documents that are not in RAGFlow yet (with
   * `only`: just those whose hash is listed). Returns the hashes of
   * attachments RAGFlow rejected; they go into the mail's metadata, so the
   * next full sync retries them and `mail status --skipped` lists them.
   */
  const uploadAttachments = async (rendered: MailDocument, where: string, only?: Set<string>): Promise<string[]> => {
    const files = rendered.attachments.flatMap((a) => a.files).filter((f) => !only || only.has(attachmentHash(f.sha256)));
    if (!files.length) return [];
    const present = new Set((await attachmentDocsOf(rendered.mail.messageId)).map((d) => d.metaFields["attachment_id"]));
    const skipped: string[] = [];
    for (const file of files) {
      let data = file.data;
      let extension: string | undefined;
      if (file.isMail) {
        // An attached mail is rendered like a mail (its own attachments only listed).
        const inner = await renderMail(file.data, {
          locations: [],
          flags: [],
          mailLinkBase: config.mail_link_base,
          quotes: "keep",
          body: bodyOptions(ds),
          attachments: { enabled: false },
        });
        data = new TextEncoder().encode(inner.content);
        extension = ".md";
      }
      const att = attachmentDocument(file, rendered, extension);
      if (present.has(att.metaFields["attachment_id"])) continue;
      try {
        await uploadDocument(dataset, att.name, data, att.metaFields, file.isMail ? "text/markdown" : file.contentType, uploadContext);
        report.attachmentsUploaded.push(att.name);
        log.verbose(`[${datasetKey}]   attachment ${att.name}`);
      } catch (err) {
        // An error answer from RAGFlow may be permanent (file refused) or
        // temporary (server trouble); we cannot tell. Retrying at once would
        // block the cursor if permanent, so the mail is indexed without it and
        // the attachment is remembered for the next full sync. Network
        // trouble fails the whole mail (retried on the next run).
        if (!(err instanceof RagflowError) || err.code === undefined) throw err;
        skipped.push(attachmentHash(file.sha256));
        report.attachmentsSkipped.push({ what: `${where}: ${file.path}`, error: err.message });
        log.warn(`[${datasetKey}] attachment ${file.path} of ${where} rejected by RAGFlow (retried on the next --full sync): ${err.message}`);
      }
    }
    return skipped;
  };

  /** Full sync: upload the attachments skipped earlier; returns the document with updated metadata. */
  const retrySkipped = async (doc: DocumentInfo, group: Group, where: string): Promise<DocumentInfo> => {
    const hashes = skippedOf(doc);
    report.attachmentsRetried += hashes.length;
    if (dryRun) return doc;
    const first = group.sightings[0];
    const raw = first && (await deps.sessions.with(first.account, (s) => s.fetchRaw(first.folderPath, first.uid)));
    if (!raw) return doc;
    const still = await uploadAttachments(await render(raw, group), where, new Set(hashes));
    const meta = withoutKey(doc.metaFields, SKIPPED_KEY);
    if (still.length) meta[SKIPPED_KEY] = still;
    await dataset.setMetadata(doc.id, meta);
    return { ...doc, metaFields: meta };
  };

  // 5. Process.
  let uploadSlots = options.limit ?? Number.POSITIVE_INFINITY;
  const finish = (g: Group) => {
    for (const s of g.sightings) progress.get(`${s.account}\u0000${s.folderPath}`)?.tracker.finish(s.uid);
  };
  /** Write the cursor as far as every mail is finished (also during the run, so a hard abort loses little). */
  const saveCursor = () => {
    for (const p of progress.values()) next.set(p.account, p.path, { uidValidity: p.uidValidity, lastUid: p.tracker.safeUid });
    if (!dryRun) next.save();
  };
  const isNew = (g: Group) => !(g.messageId && indexed.mail(g.messageId));
  const newMails = [...groups.values()].filter(isNew).length;
  const toProcess = Math.min(newMails, options.limit ?? Number.POSITIVE_INFINITY);
  log.info(
    `${tag} ${formatCount(newMails)} new ${newMails === 1 ? "mail" : "mails"}, ${formatCount(groups.size - newMails)} already indexed` +
      (toProcess < newMails ? `; uploading ${formatCount(toProcess)} (--limit)` : ""),
  );
  const processStarted = Date.now();
  let processed = 0;
  let lastCursorSave = processStarted;
  const showProgress = () => {
    const eta = remainingMs(processed, toProcess, Date.now() - processStarted);
    log.status(
      `${tag} ${formatCount(processed)} of ${formatCount(toProcess)} new mails` +
        ` · ${formatCount(report.attachmentsUploaded.length)} attachments` +
        (report.updated.length ? ` · ${formatCount(report.updated.length)} updated` : "") +
        (report.failed.length ? ` · ${formatCount(report.failed.length)} failed` : "") +
        (eta === undefined ? "" : ` · ~${formatDuration(eta)} left`),
    );
  };
  const pool = await runPool(
    groups.values(),
    async (group) => {
      const counts = isNew(group) && uploadSlots > 0;
      try {
        await processGroup(group);
      } finally {
        if (counts) processed++;
        showProgress();
        if (Date.now() - lastCursorSave >= (options.cursorSaveIntervalMs ?? CURSOR_SAVE_INTERVAL_MS)) {
          lastCursorSave = Date.now();
          saveCursor();
        }
      }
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
  log.status(undefined);

  /**
   * Update a mail's locations, or defer it if RAGFlow refuses because the
   * document is still queued or being parsed. A deferred mail is not finished,
   * so the cursor stays before it and the next run tries again; that is
   * routine while RAGFlow has a parse backlog, hence no error. Returns whether
   * the mail is done.
   */
  async function updateLocationsOrDefer(doc: DocumentInfo, parentId: string, group: Group, where: string): Promise<boolean> {
    try {
      await updateLocations(doc, parentId, group.sightings);
      return true;
    } catch (err) {
      if (!isDocumentBusy(err)) throw err;
      report.deferred.push(where);
      log.verbose(`[${datasetKey}] deferred ${where}: ${(err as Error).message}`);
      return false;
    }
  }

  async function processGroup(group: Group): Promise<void> {
    const where = describe(group);
    let doc = group.messageId ? indexed.mail(group.messageId) : undefined;
    if (doc && group.messageId) {
      if (mode === "full" && skippedOf(doc).length) doc = await retrySkipped(doc, group, where);
      if (await updateLocationsOrDefer(doc, group.messageId, group, where)) finish(group);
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
    const rendered = await render(raw, group);
    if (!group.messageId) {
      // Identity of a mail without Message-ID comes from its content hash.
      const id = rendered.mail.messageId;
      await indexed.load([id]);
      const known = indexed.mail(id);
      if (known) {
        serverIds.add(id);
        if (await updateLocationsOrDefer(known, id, group, where)) finish(group);
        return;
      }
      serverIds.add(id);
      if (dryRun) {
        report.uploaded.push(where);
        return;
      }
    }
    // Attachments first, the mail last: an existing mail document then means
    // "complete", and a retried mail skips attachments already uploaded.
    const skipped = await uploadAttachments(rendered, where);
    const meta = skipped.length ? { ...rendered.metaFields, [SKIPPED_KEY]: skipped } : rendered.metaFields;
    await uploadDocument(dataset, rendered.name, new TextEncoder().encode(rendered.content), meta, "text/markdown", uploadContext);
    report.uploaded.push(rendered.name);
    log.verbose(`[${datasetKey}] upload ${rendered.name}`);
    finish(group);
  }

  // 6. Delete (full sync only, and only on complete information).
  // A full sync always lists every document (step 3); `complete` guards that.
  const allDocuments = indexed.all;
  if (mode === "full" && indexed.complete && !report.stopped && report.discoveryErrors === 0) {
    const keep = new Set<string>();
    const doomed: DocumentInfo[] = [];
    for (const d of allDocuments) {
      const m = d.metaFields;
      // A mail document is kept if its mail is on the server; an attachment if
      // its mail is. Each identity only once (later copies are duplicates).
      const identity =
        m["kind"] === "mail" && typeof m["message_id"] === "string" && serverIds.has(m["message_id"])
          ? `mail:${m["message_id"]}`
          : m["kind"] === "attachment" && typeof m["parent_message_id"] === "string" && serverIds.has(m["parent_message_id"]) && typeof m["attachment_id"] === "string"
            ? `attachment:${m["attachment_id"]}`
            : undefined;
      if (identity && !keep.has(identity)) keep.add(identity);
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
      const result = dryRun ? { deleted: doomed } : await deleteInBatches(dataset, doomed);
      report.deleted = result.deleted.map((d) => d.name);
      if ("error" in result && result.error) {
        // The rest is found again by the next full sync.
        report.failed.push({ what: "deleting documents of mails gone from the server", error: result.error });
        log.error(`[${datasetKey}] deleting documents of mails gone from the server: ${result.error}`);
      }
    }
  }

  // 7. Cursor.
  saveCursor();
  return report;
}

/**
 * Upload one document completely (file and metadata), or leave nothing behind.
 * Then request parsing; if that fails, the document is complete anyway and the
 * next run's repair step starts the parsing.
 */
async function uploadDocument(
  dataset: DatasetPort,
  name: string,
  data: Uint8Array,
  meta: MetaFields,
  contentType: string,
  context: { log: Logger; retryDelaysMs: readonly number[] },
): Promise<void> {
  const [doc] = await dataset.upload([{ name, data, contentType }]);
  if (!doc) throw new Error("RAGFlow did not return the uploaded document");
  // Setting metadata replaces it as a whole, so repeating it is safe. RAGFlow
  // reports temporary trouble (e.g. its search index not ready) as errors too.
  const retryable = { delaysMs: context.retryDelaysMs, onRetry: (err: unknown, n: number) => context.log.verbose(`  retry ${n} for ${name}: ${(err as Error).message}`) };
  try {
    await retry(() => dataset.setMetadata(doc.id, meta), retryable);
  } catch (err) {
    // Without metadata the document is an orphan; remove it now (the next
    // run's repair step would, too, if this fails as well).
    await dataset.deleteDocuments([doc.id]).catch(() => undefined);
    throw err;
  }
  try {
    await retry(() => dataset.startParsing([doc.id]), retryable);
  } catch (err) {
    context.log.warn(`parsing of ${name} not started (the next sync starts it): ${(err as Error).message}`);
  }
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

function bodyOptions(ds: DatasetConfig) {
  return { minImageBytes: ds.min_image_bytes, excerpt: ds.excerpt };
}

function attachmentOptions(ds: DatasetConfig): AttachmentOptions {
  const a = ds.attachments;
  return {
    enabled: a.enabled,
    maxBytes: a.max_bytes,
    minImageBytes: ds.min_image_bytes,
    archiveMaxDepth: a.archive_max_depth,
    archiveMaxMembers: a.archive_max_members,
    archiveMaxTotalBytes: a.archive_max_total_bytes,
  };
}

function withoutKey(meta: MetaFields, key: string): MetaFields {
  return Object.fromEntries(Object.entries(meta).filter(([k]) => k !== key));
}

function describe(group: Group): string {
  const s = group.sightings[0];
  const where = s ? `${s.account}/${s.folderName} UID ${s.uid}` : "?";
  return group.messageId ? `${where} <${group.messageId}>` : where;
}
