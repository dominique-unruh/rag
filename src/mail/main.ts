/**
 * `mail` command entry point.
 *
 *   mail sync     sync IMAP folders into RAGFlow datasets (incremental or --full)
 *   mail status   show what is in the datasets and the cursor state
 *   mail login    OAuth2 sign-in for Microsoft 365 accounts (auth: xoauth2)
 *   mail show     print a document in RAGFlow (metadata, content, chunks)
 *   mail render   show the document generated for one .eml file (debugging)
 */
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { Command, Option } from "commander";
import { loadConfigFile, resolveConfigPath, type ConfigFile } from "../shared/config.ts";
import { acquireLock } from "../shared/files.ts";
import { consoleLogger, type Logger } from "../shared/log.ts";
import { formatCount } from "../shared/progress.ts";
import {
  connectRagflow,
  type Dataset,
  type DatasetPort,
  type DocumentInfo,
  openDataset,
  parseDocumentRef,
  type Ragflow,
  visionParserConfig,
} from "../shared/ragflow/index.ts";
import { Secrets } from "../shared/secrets.ts";
import { installInterruptHandler } from "../shared/stop.ts";
import { type DatasetConfig, DEFAULT_MAIL_LINK_BASE, loadMailConfig, type MailConfig } from "./config.ts";
import { Cursor } from "./cursor.ts";
import { attachmentDocument, QUOTE_MODES, type QuoteMode, renderMail } from "./render.ts";
import { ImapSession } from "./imap.ts";
import { accountOAuth, SessionPool, sessionFactory } from "./sessions.ts";
import { skippedOf, type SyncReport, syncDataset } from "./sync.ts";

const program = new Command("mail").description("Sync IMAP mailboxes into RAGFlow datasets");

const configOption = new Option("-c, --config <file>", "config file (default: $RAG_CONFIG or ./config.yaml)");
const datasetOption = new Option("-d, --dataset <key...>", "only these datasets (keys under mail.datasets; default: all)");

program
  .command("sync")
  .description("bring the RAGFlow datasets up to date with the IMAP folders")
  .addOption(configOption)
  .addOption(datasetOption)
  .option("--full", "list everything on the server: also apply flag changes, moves and deletions")
  .option("-n, --dry-run", "show what would change, change nothing")
  .option("--create", "create datasets that do not exist yet")
  .option("--limit <n>", "upload at most n new mails per dataset", positiveInt)
  .option("--parallelism <n>", "mails processed at once (default: mail.parallelism)", positiveInt)
  .option("--allow-large-deletion", "let a full sync delete more documents than the safety limit")
  .option("--reauth", "ask whether to keep each stored password and OAuth2 login")
  .option("-v, --verbose", "log every mail and folder")
  .action(async (opts: SyncCliOptions) => {
    process.exitCode = await runSync(opts);
  });

program
  .command("status")
  .description("show document counts per dataset and the cursor state")
  .addOption(configOption)
  .addOption(datasetOption)
  .option("--skipped", "also list mails with attachments RAGFlow refused (lists all documents: slow on big datasets)")
  .action(async (opts: { config?: string; dataset?: string[]; skipped?: boolean }) => {
    const { configFile, mail, secrets } = setup(opts.config, false);
    const ragflow = await connectRagflow(configFile, secrets);
    for (const [key, ds] of datasetKeys(mail, opts.dataset)) await printStatus(ragflow, configFile, mail, key, ds, opts.skipped ?? false);
  });

program
  .command("login")
  .description("sign in (again) with OAuth2 for accounts with auth: xoauth2, and test the IMAP login")
  .addOption(configOption)
  .requiredOption("-a, --account <key...>", "accounts (keys under mail.accounts)")
  .action(async (opts: { config?: string; account: string[] }) => {
    const { mail, secrets } = setup(opts.config, false);
    const { signal, dispose } = installInterruptHandler();
    try {
      for (const id of opts.account) {
        const account = mail.accounts[id];
        if (!account) throw new Error(`unknown account "${id}" (configured: ${Object.keys(mail.accounts).join(", ")})`);
        if (account.auth !== "xoauth2") throw new Error(`account "${id}" does not use OAuth2 (auth: ${account.auth})`);
        const login = accountOAuth(id, account, secrets, signal);
        await login.login();
        const session = await ImapSession.connect(account, { accessToken: await login.accessToken() });
        const folders = await session.listFolders();
        await session.close();
        process.stdout.write(`${id}: IMAP login works (${folders.length} folders)\n`);
      }
    } finally {
      dispose();
    }
  });

program
  .command("render")
  .description("print the RAGFlow document (text and metadata) generated for a .eml file")
  .argument("<file>", "raw mail (.eml)")
  .option("--full", "print embedded images in full instead of abbreviating them")
  .addOption(new Option("--quotes <mode>", "quoted history at the end of replies").choices(QUOTE_MODES).default("trim-if-parent-known"))
  .option("--parent-known", "pretend the mail replied to is indexed (for --quotes trim-if-parent-known)")
  .option("--min-image-bytes <n>", "drop inline images smaller than this", (v) => Number.parseInt(v, 10), 4096)
  .option("--mail-link-base <url>", "mail-link landing page", DEFAULT_MAIL_LINK_BASE)
  .action(async (file: string, opts: { full?: boolean; quotes: QuoteMode; parentKnown?: boolean; minImageBytes: number; mailLinkBase: string }) => {
    const doc = await renderMail(new Uint8Array(readFileSync(file)), {
      locations: [],
      flags: [],
      mailLinkBase: opts.mailLinkBase,
      quotes: opts.quotes,
      parentKnown: opts.parentKnown ?? false,
      body: { minImageBytes: opts.minImageBytes },
    });
    const content = opts.full ? doc.content : abbreviateDataUris(doc.content);
    process.stdout.write(`name: ${doc.name}\n\n${content}\n--- meta_fields\n${JSON.stringify(doc.metaFields, null, 2)}\n`);
    const files = doc.attachments.flatMap((a) => a.files);
    if (files.length) {
      process.stdout.write(`--- attachment documents\n`);
      for (const f of files) {
        const { name } = attachmentDocument(f, doc, f.isMail ? ".md" : undefined);
        process.stdout.write(`${name}  (${f.contentType}, ${f.data.length} bytes${f.isMail ? ", rendered as mail" : ""})\n`);
      }
    }
  });

program
  .command("show")
  .description("print a document in RAGFlow: its metadata and stored content (and with --chunks, what parsing made of it)")
  .argument(
    "<document>",
    "URL copied from the web UI (…?id=<dataset>&doc_id=<document>), <dataset id>/<document id>, " +
      "a document id, or a mail's Message-ID (the last two are looked up in the configured datasets)",
  )
  .addOption(configOption)
  .addOption(datasetOption)
  .option("--chunks", "also print the chunks parsing produced")
  .option("--full", "print embedded images in full instead of abbreviating them")
  .action(async (ref: string, opts: { config?: string; dataset?: string[]; chunks?: boolean; full?: boolean }) => {
    const { configFile, mail, secrets } = setup(opts.config, false);
    const ragflow = await connectRagflow(configFile, secrets);
    await showDocument(ragflow, mail, ref, opts);
  });

/** Resolve a document reference (see the `show` command) and print the document. */
async function showDocument(
  ragflow: Ragflow,
  mail: MailConfig,
  input: string,
  opts: { dataset?: string[]; chunks?: boolean; full?: boolean },
): Promise<void> {
  const all = await ragflow.listDatasets();
  const datasetName = (id: string) => all.find((d) => d.id === id)?.name ?? "(unknown dataset)";
  // Where to search when the reference does not name the dataset: the configured ones.
  const candidates = () =>
    datasetKeys(mail, opts.dataset).flatMap(([, ds]) => all.filter((d) => d.name === ds.name).map((d) => ragflow.dataset(d.id)));

  const ref = parseDocumentRef(input);
  const found: { dataset: Dataset; doc: DocumentInfo }[] = [];
  if (ref.kind === "id" && ref.datasetId) {
    const dataset = ragflow.dataset(ref.datasetId);
    const doc = await dataset.getDocument(ref.documentId);
    if (doc) found.push({ dataset, doc });
  } else if (ref.kind === "id") {
    for (const dataset of candidates()) {
      const doc = await dataset.getDocument(ref.documentId);
      if (doc) found.push({ dataset, doc });
    }
  } else {
    // A Message-ID, with or without angle brackets: the mail and its attachments.
    const messageId = ref.text.replace(/^<|>$/g, "");
    if (!messageId.includes("@")) throw new Error(`not a document URL, id or Message-ID: ${input}`);
    for (const dataset of candidates()) {
      const hits = [
        ...(await dataset.listDocuments({ metadata: { message_id: [messageId] } })),
        ...(await dataset.listDocuments({ metadata: { parent_message_id: [messageId] } })),
      ];
      if (hits.length === 0 && (await dataset.countDocuments()) > 9000) {
        // RAGFlow's metadata filter misses documents beyond the first 10,000 (see sync.ts, step 4).
        process.stderr.write(`not found by RAGFlow's metadata filter; scanning all documents of ${datasetName(dataset.id)}…\n`);
        for await (const d of dataset.documents()) {
          if (d.metaFields["message_id"] === messageId || d.metaFields["parent_message_id"] === messageId) hits.push(d);
        }
      }
      for (const doc of hits) found.push({ dataset, doc });
    }
  }
  if (found.length === 0) throw new Error(`no such document: ${input}`);

  const out = (s: string) => process.stdout.write(s);
  for (const [i, { dataset, doc }] of found.entries()) {
    if (i > 0) out("\n");
    out(`=== ${doc.name}\n`);
    out(`dataset: ${datasetName(dataset.id)} (${dataset.id})\ndocument: ${doc.id}\n`);
    out(`status: ${doc.status}${doc.chunkCount ? `, ${doc.chunkCount} chunks` : ""}${doc.progressMessage && doc.status === "FAILED" ? ` (${doc.progressMessage.trim()})` : ""}\n`);
    out(`--- metadata\n${JSON.stringify(doc.metaFields, null, 2)}\n`);
    const data = await dataset.download(doc.id);
    const text = decodeText(data);
    out(
      text === undefined
        ? `--- content: binary file, ${formatCount(data.length)} bytes (see --chunks for the parsed text)\n`
        : `--- content\n${opts.full ? text : abbreviateDataUris(text)}${text.endsWith("\n") ? "" : "\n"}`,
    );
    if (opts.chunks) {
      let n = 0;
      for await (const chunk of dataset.chunks(doc.id)) {
        out(`--- chunk ${++n}\n${opts.full ? chunk.content : abbreviateDataUris(chunk.content)}\n`);
      }
      if (n === 0) out(`--- no chunks (not parsed yet)\n`);
    }
  }
}

/** The bytes as text if they are valid UTF-8 without NUL bytes, else undefined (binary). */
function decodeText(data: Uint8Array): string | undefined {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    return text.includes("\u0000") ? undefined : text;
  } catch {
    return undefined;
  }
}

/** Shorten embedded images (`data:` URIs) so a document stays readable on the terminal. */
function abbreviateDataUris(text: string): string {
  return text.replace(/data:([^;,\s)]+);base64,([A-Za-z0-9+/=]+)/g, (_m, type: string, data: string) => `data:${type};base64,…${data.length} chars…`);
}

/** A dataset that does not exist yet, for dry runs: empty, and refuses writes. */
const EMPTY_DATASET: DatasetPort = {
  id: "(not created yet)",
  async *documents() {},
  listDocuments: async () => [],
  countDocuments: async () => 0,
  upload: async () => {
    throw new Error("dry run: no uploads");
  },
  setMetadata: async () => {
    throw new Error("dry run: no metadata updates");
  },
  startParsing: async () => undefined,
  deleteDocuments: async () => undefined,
};

interface SyncCliOptions {
  config?: string;
  dataset?: string[];
  full?: boolean;
  dryRun?: boolean;
  create?: boolean;
  limit?: number;
  parallelism?: number;
  allowLargeDeletion?: boolean;
  reauth?: boolean;
  verbose?: boolean;
}

/** Sync the selected datasets one after another. Returns the process exit code. */
async function runSync(opts: SyncCliOptions): Promise<number> {
  const log = consoleLogger({ verbose: opts.verbose ?? false });
  const { configFile, mail, secrets } = setup(opts.config, opts.reauth ?? false);
  const ragflow = await connectRagflow(configFile, secrets);
  const { signal, dispose } = installInterruptHandler();
  let exitCode = 0;
  try {
    for (const [key, ds] of datasetKeys(mail, opts.dataset)) {
      if (signal.requested) break;
      const cursorFile = cursorPath(configFile, mail, key);
      const release = acquireLock(`${cursorFile}.lock`);
      const sessions = new SessionPool(sessionFactory(mail.accounts, secrets, signal), opts.parallelism ?? mail.parallelism);
      try {
        let target: DatasetPort;
        const existing = await ragflow.findDataset(ds.name);
        if (existing) {
          target = ragflow.dataset(existing.id);
        } else if (opts.dryRun && opts.create) {
          // Show the full plan for a first run: the dataset would start empty.
          log.info(`[${key}] dataset "${ds.name}" does not exist; it would be created`);
          target = EMPTY_DATASET;
        } else {
          const opened = await openDataset(ragflow, {
            name: ds.name,
            create: opts.create ?? false,
            ...(ds.vision ? { parserConfig: visionParserConfig() } : {}),
          });
          if (opened.created) log.info(`[${key}] created dataset "${ds.name}"`);
          target = opened.dataset;
        }
        const report = await syncDataset(
          {
            datasetKey: key,
            config: mail,
            mode: opts.full ? "full" : "incremental",
            dryRun: opts.dryRun ?? false,
            cursorFile,
            parallelism: opts.parallelism ?? mail.parallelism,
            ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
            ...(opts.allowLargeDeletion ? { allowLargeDeletion: true } : {}),
          },
          { dataset: target, sessions, stop: signal, log },
        );
        printReport(log, key, report);
        if (report.failed.length || report.discoveryErrors) exitCode = 1;
      } catch (err) {
        log.error(`[${key}] ${(err as Error).message}`);
        exitCode = 1;
      } finally {
        await sessions.closeAll();
        release();
      }
    }
  } finally {
    dispose();
  }
  return exitCode;
}

function printReport(log: Logger, key: string, r: SyncReport): void {
  const would = r.dryRun ? "would be " : "";
  log.info(
    `[${key}] ${r.mode} sync${r.dryRun ? " (dry run)" : ""}${r.stopped ? " — stopped early" : ""}: ` +
      `${r.listed} ${r.listed === 1 ? "mail" : "mails"} listed; ${r.uploaded.length} ${would}uploaded, ${r.updated.length} ${would}updated, ` +
      `${r.deleted.length} ${would}deleted, ${r.failed.length} failed` +
      (r.skippedByLimit ? `, ${r.skippedByLimit} left for later (--limit)` : "") +
      (r.deletionsWithheld ? `, ${r.deletionsWithheld} deletions withheld (safety limit)` : ""),
  );
  if (r.deferred.length) {
    log.warn(
      `[${key}] ${r.deferred.length} location ${r.deferred.length === 1 ? "update" : "updates"} deferred: RAGFlow is still parsing ` +
        `${r.deferred.length === 1 ? "that document" : "those documents"}; the next run retries (--verbose lists them)`,
    );
  }
  if (r.repair.errors.length) log.warn(`[${key}] repair incomplete (${r.repair.errors.length} failed requests); the next run tries again`);
  if (r.repair.deleted.length || r.repair.parsingStarted.length) {
    log.info(`[${key}] repair: ${r.repair.deleted.length} half-finished uploads ${would}deleted, parsing ${would}started for ${r.repair.parsingStarted.length}`);
  }
  if (r.attachmentsRetried) log.info(`[${key}] ${r.attachmentsRetried} previously skipped attachments ${r.dryRun ? "would be " : ""}retried`);
  if (r.attachmentsSkipped.length) {
    log.warn(`[${key}] ${r.attachmentsSkipped.length} attachments skipped (RAGFlow refused them); a --full sync retries them:`);
    for (const s of r.attachmentsSkipped) log.warn(`  ${s.what}: ${s.error}`);
  }
  if (r.dryRun) {
    for (const [label, items] of [["upload", r.uploaded], ["update", r.updated], ["delete", r.deleted]] as const) {
      for (const item of items.slice(0, 20)) log.info(`  ${label}: ${item}`);
      if (items.length > 20) log.info(`  … and ${items.length - 20} more to ${label}`);
    }
  }
}

async function printStatus(ragflow: Ragflow, configFile: ConfigFile, mail: MailConfig, key: string, ds: DatasetConfig, listSkipped: boolean): Promise<void> {
  const info = await ragflow.findDataset(ds.name);
  if (!info) {
    process.stdout.write(`${key}: dataset "${ds.name}" does not exist yet\n`);
    return;
  }
  const dataset = ragflow.dataset(info.id);
  const count = (status: Parameters<typeof dataset.countDocuments>[0]) => dataset.countDocuments(status);
  const [total, done, busy, failed, unstarted, reportedNoMeta] = await Promise.all([
    count({}),
    count({ status: ["COMPLETED"] }),
    count({ status: ["CREATED", "SCHEDULED", "RUNNING"] }),
    count({ status: ["FAILED"] }),
    count({ status: ["UNSTART"] }),
    count({ withoutMetadata: true }),
  ]);
  // RAGFlow's count is wrong on big datasets (see repairDataset); check it.
  const candidates = reportedNoMeta ? await dataset.listDocuments({ withoutMetadata: true }) : [];
  const misreported = candidates.filter((d) => Object.keys(d.metaFields).length > 0);
  const noMeta = candidates.length - misreported.length;
  const metaNote =
    reportedNoMeta === 0
      ? ""
      : `, ${noMeta} without metadata${noMeta ? " (repaired on next sync)" : ""}` +
        (noMeta !== reportedNoMeta ? ` [RAGFlow's filter claims ${reportedNoMeta}; ${reportedNoMeta - noMeta} of them do have metadata]` : "");
  const cursorFile = cursorPath(configFile, mail, key);
  let cursorInfo: string;
  try {
    const cursor = Cursor.load(cursorFile, key);
    cursorInfo = cursor ? `cursor updated ${statSync(cursorFile).mtime.toISOString()}` : "no cursor (next sync runs as full sync)";
  } catch (err) {
    cursorInfo = `cursor unreadable: ${(err as Error).message}`;
  }
  process.stdout.write(
    `${key}: "${ds.name}" — ${total} documents: ${done} parsed, ${busy} in progress, ${failed} failed, ${unstarted} not started` +
      `${metaNote}; ${cursorInfo}\n`,
  );
  if (misreported.length) await checkMetadataLookup(dataset, misreported);
  if (listSkipped) {
    const affected = (await dataset.listDocuments()).filter((d) => d.metaFields["kind"] === "mail" && skippedOf(d).length);
    process.stdout.write(
      affected.length
        ? `  mails with skipped attachments (a --full sync retries them; the sync log names the files):\n` +
            affected.map((d) => `    ${d.name}: ${skippedOf(d).length}\n`).join("")
        : "  no skipped attachments\n",
    );
  }
}

/**
 * Whether RAGFlow's metadata filter still has its 10,000-document limit
 * (https://github.com/infiniflow/ragflow/issues/16524): a sample of the
 * documents it misreports is looked up by Message-ID. The sync lists all
 * documents instead, so this is information (for the chat), not a blocker.
 */
async function checkMetadataLookup(dataset: Dataset, docs: DocumentInfo[]): Promise<void> {
  const sample = docs.filter((d) => typeof d.metaFields["message_id"] === "string").slice(0, 5);
  let found = 0;
  for (const d of sample) {
    const hits = await dataset.listDocuments({ metadata: { message_id: [d.metaFields["message_id"] as string] } });
    if (hits.some((h) => h.id === d.id)) found++;
  }
  process.stdout.write(
    sample.length === 0
      ? "  (no mail among them to test the Message-ID lookup with)\n"
      : `  RAGFlow's Message-ID filter finds ${found} of ${sample.length} sampled such documents` +
          (found === sample.length
            ? " (fixed on the server)\n"
            : " (RAGFlow's 10,000 limit, issue #16524; the sync does not depend on it, but chat metadata filters may miss documents)\n"),
  );
}

function setup(configPath: string | undefined, reauth: boolean): { configFile: ConfigFile; mail: MailConfig; secrets: Secrets } {
  const configFile = loadConfigFile(configPath);
  const mail = loadMailConfig(configFile);
  const secrets = new Secrets({ baseDir: path.dirname(configFile.path), reauth });
  return { configFile, mail, secrets };
}

/** The selected datasets as [key, config] pairs (all if none selected); unknown keys are an error. */
function datasetKeys(mail: MailConfig, selected: string[] | undefined): [string, DatasetConfig][] {
  return (selected ?? Object.keys(mail.datasets)).map((k) => {
    const ds = mail.datasets[k];
    if (!ds) throw new Error(`unknown dataset "${k}" (configured: ${Object.keys(mail.datasets).join(", ")})`);
    return [k, ds];
  });
}

function cursorPath(configFile: ConfigFile, mail: MailConfig, key: string): string {
  return path.join(resolveConfigPath(configFile, mail.cache_dir), `${key}.json`);
}

function positiveInt(value: string): number {
  const n = Number.parseInt(value, 10);
  if (!Number.isInteger(n) || n < 1) throw new Error(`expected a positive integer, got "${value}"`);
  return n;
}

try {
  await program.parseAsync();
} catch (err) {
  // Expected failures (config, secrets, network, login) are explained by their
  // message; a stack trace only with RAG_DEBUG set.
  process.stderr.write(`error: ${process.env["RAG_DEBUG"] ? ((err as Error).stack ?? String(err)) : ((err as Error).message ?? String(err))}\n`);
  process.exitCode = 1;
}
