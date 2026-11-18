/**
 * The `mail:` section of the joint config file (PLAN.md §4).
 *
 * Accounts (how to reach a mailbox) and datasets (where mail goes) are
 * separate layers: a dataset lists sources, each source picks folders of one
 * account. So any account or folder can be routed to any dataset.
 */
import { z } from "zod";
import { configSection, type ConfigFile } from "../shared/config.ts";
import { secretRefSchema, type SecretRef } from "../shared/secrets.ts";
import { QUOTE_MODES } from "./render.ts";

/** Default mail-link landing page (the hosted mail-link webapp). */
export const DEFAULT_MAIL_LINK_BASE = "https://qis.rwth-aachen.de/people/unruh/tools/mail-link/";

/** Folder glob list: `*` matches within one level, `**` across levels; levels are separated by "/". */
const folderGlobs = z.array(z.string().min(1));

export const accountSchema = z.strictObject({
  host: z.string().min(1),
  /** Default: 993 for `tls`, 143 otherwise. */
  port: z.number().int().positive().optional(),
  /** `none` exists for local test servers only. */
  security: z.enum(["tls", "starttls", "none"]).default("tls"),
  username: z.string().min(1),
  /**
   * `password`: let the client pick LOGIN or AUTHENTICATE PLAIN; `plain` /
   * `login`: force one (some servers reject LOGIN); `xoauth2`: OAuth2 (Microsoft 365).
   */
  auth: z.enum(["password", "plain", "login", "xoauth2"]).default("password"),
  /** Default: keyring entry `imap:<host>:<username>` (the name the earlier tool used). */
  password: secretRefSchema.optional(),
  /** Folders of this account never synced, whatever a dataset selects. */
  exclude_folders: folderGlobs.default([]),
});
export type AccountConfig = z.output<typeof accountSchema>;

const sourceSchema = z.strictObject({
  account: z.string().min(1),
  /** Folders to include (default: all). */
  folders: folderGlobs.default(["**"]),
  exclude_folders: folderGlobs.default([]),
});
export type SourceConfig = z.output<typeof sourceSchema>;

const datasetSchema = z.strictObject({
  /** Dataset name in RAGFlow (looked up by name in the key owner's workspace). */
  name: z.string().min(1),
  sources: z.array(sourceSchema).min(1),
  quotes: z.enum(QUOTE_MODES).default("trim-if-parent-known"),
  excerpt: z
    .strictObject({
      target: z.number().int().positive().default(800),
      min: z.number().int().nonnegative().default(200),
      max: z.number().int().positive().default(1000),
    })
    .prefault({}),
  /** Inline images smaller than this are dropped. */
  min_image_bytes: z.number().int().nonnegative().default(4096),
  /** Let RAGFlow describe images with the vision model (set when the dataset is created). */
  vision: z.boolean().default(true),
  /** Attachments as their own documents (PLAN.md §6.3). */
  attachments: z
    .strictObject({
      enabled: z.boolean().default(true),
      max_bytes: z.number().int().positive().default(20 * 1024 * 1024),
      archive_max_depth: z.number().int().nonnegative().default(2),
      archive_max_members: z.number().int().positive().default(200),
      archive_max_total_bytes: z.number().int().positive().default(200 * 1024 * 1024),
    })
    .prefault({}),
});
export type DatasetConfig = z.output<typeof datasetSchema>;

export const mailConfigSchema = z
  .strictObject({
    /** Mails processed in parallel; also the most that a hard abort can lose. */
    parallelism: z.number().int().min(1).max(64).default(4),
    mail_link_base: z.url().default(DEFAULT_MAIL_LINK_BASE),
    /** Where the incremental-sync cursor files live (a pure cache). */
    cache_dir: z.string().default("~/.cache/rag/mail"),
    accounts: z.record(z.string(), accountSchema),
    datasets: z.record(z.string(), datasetSchema),
  })
  .superRefine((cfg, ctx) => {
    for (const [id, ds] of Object.entries(cfg.datasets)) {
      ds.sources.forEach((s, i) => {
        if (!(s.account in cfg.accounts)) {
          ctx.addIssue({
            code: "custom",
            path: ["datasets", id, "sources", i, "account"],
            message: `unknown account "${s.account}" (defined: ${Object.keys(cfg.accounts).join(", ") || "none"})`,
          });
        }
      });
      if (ds.excerpt.min > ds.excerpt.max) {
        ctx.addIssue({ code: "custom", path: ["datasets", id, "excerpt"], message: "excerpt.min must not exceed excerpt.max" });
      }
    }
  });
export type MailConfig = z.output<typeof mailConfigSchema>;

export function loadMailConfig(config: ConfigFile): MailConfig {
  return configSection(config, "mail", mailConfigSchema);
}

/** The secret reference for an account's password (explicit, or the default keyring entry). */
export function passwordRef(account: AccountConfig): SecretRef {
  return account.password ?? { keyring: `imap:${account.host}:${account.username}` };
}
