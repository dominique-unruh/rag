/**
 * `mail` command entry point.
 *
 * Subcommands so far:
 *   mail render <file.eml>   show the document that would be uploaded for a mail
 */
import { readFileSync } from "node:fs";
import { Command, Option } from "commander";
import { QUOTE_MODES, type QuoteMode, renderMail } from "./render.ts";

/** Default mail-link landing page (hosted mail-link webapp). */
export const DEFAULT_MAIL_LINK_BASE = "https://qis.rwth-aachen.de/people/unruh/tools/mail-link/";

const program = new Command("mail").description("Sync IMAP mailboxes into RAGFlow datasets");

program
  .command("render")
  .description("print the RAGFlow document (text and metadata) generated for a .eml file")
  .argument("<file>", "raw mail (.eml)")
  .option("--full", "print embedded images in full instead of abbreviating them")
  .addOption(
    new Option("--quotes <mode>", "quoted history at the end of replies").choices(QUOTE_MODES).default("trim-if-parent-known"),
  )
  .option("--parent-known", "pretend the mail replied to is already indexed (for --quotes trim-if-parent-known)")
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
    const content = opts.full
      ? doc.content
      : doc.content.replace(/\(data:([^;]+);base64,([A-Za-z0-9+/=]+)\)/g, (_m, type: string, data: string) => `(data:${type};base64,…${data.length} chars…)`);
    process.stdout.write(`name: ${doc.name}\n\n${content}\n--- meta_fields\n${JSON.stringify(doc.metaFields, null, 2)}\n`);
    if (doc.attachments.length) {
      process.stdout.write(`--- attachments (separate documents)\n`);
      for (const a of doc.attachments) process.stdout.write(`${a.filename ?? "(unnamed)"}  ${a.mimeType}  ${a.data.length} bytes\n`);
    }
  });

await program.parseAsync();
