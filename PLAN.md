# Plan: feeding personal sources into RAGFlow

## 1. Goal and ground rules

RAGFlow (v1.0.0, https://ragflow.qis.rwth-aachen.de) does the indexing, retrieval and
chat. It runs on the k8s server, which is managed outside this repo.

This repo contains **feeder commands**. Each command reads one kind of source and keeps
RAGFlow datasets in sync with it through the HTTP API. The first command is **`mail`**
(IMAP). Later ones (documents/notes folders, Zulip, …) are independent commands, planned
when we get to them.

- **TypeScript**, Node ≥ 22, strict mode.
- **Written from scratch.** `old/` is an archive. Reusing an idea from it is asked about
  first, not assumed.
- **Sync is run by hand.** It must be safe to repeat and safe to abort at any point.
- **Real data is only touched by the user.** The user runs the feeder on their own
  machine, with their own RAGFlow key and mail credentials. Development and tests use
  only fake mail on a local IMAP server and the RAGFlow **sandbox** account
  (credentials in `secrets/`).

## 2. Repository layout

```
package.json  tsconfig.json  eslint.config.js  vitest.config.ts
config.example.yaml          # committed; real config.yaml is gitignored
src/
  shared/                    # clean, general APIs used by several commands
  mail/                      # the `mail` command
  <later: documents/, zulip/, …>
test/
  shared/  mail/             # mirrors src/
  fixtures/mail/             # fake mails only
  imap-server/               # run + seed a local Dovecot for integration tests
```

- `src/<command>/` may import `src/shared/` but no other command.
- `src/shared/` imports no command.
- Both rules are enforced by ESLint.
- **`src/shared` is a designed API, not a utils drawer.** Something goes in only once it
  is a real, general concept (e.g. "a RAGFlow dataset", "a sync target", "secret
  resolution"). It gets a clean interface and its own tests. Command-specific special
  cases stay in the command. When two commands seem to need the same helper, the
  generalisation is designed (and discussed) first.

Expected shared modules, to be refined while building `mail`:
- `ragflow/`: typed API client for datasets, documents, upload, metadata, parsing and
  listing.
- `config`: loading and validating the joint config file.
- `secrets`: resolving credentials.
- `sync`: a generic "make the dataset match this set of items" engine (§6.5).
  **Deferred:** the sync logic lives in `src/mail/sync.ts` for now and is extracted
  once a second command exists, so its API is designed against two real users. Already
  shared: worker pool with graceful stop (`pool.ts`), state files and lock
  (`files.ts`), dataset open/create and repair (`ragflow/maintenance.ts`), logging.

## 3. Libraries (proposed)

| Need | Library |
|---|---|
| IMAP | `imapflow` |
| MIME parsing | `postal-mime` |
| HTML → Markdown | `turndown` (+ GFM plugin) |
| Archives | `yauzl` (zip); others: see §6.3 |
| mail-link generation | `mail-link` (the user's npm package) |
| Config | `yaml` + `zod` |
| Keyring | `@napi-rs/keyring` |
| CLI | `commander` |
| Tests | `vitest`; `tsx` to run without a build step |

## 4. Configuration: one file, one section per command

```yaml
ragflow:                       # shared by all commands
  base_url: https://ragflow.qis.rwth-aachen.de
  api_key: { keyring: ragflow_api_key }   # or { file: secrets/ragflow-sandbox-api-key }

mail:                          # only read by the mail command
  parallelism: 4
  accounts:
    unruh-de:   { host: imap.ionos.de, username: dominique@unruh.de }
    centroid:   { host: centroid.qis.rwth-aachen.de, username: unruh }
    rwth:       { host: mail.rwth-aachen.de, username: ja466310@cs.rwth-aachen.de }
    qis-office: { host: mail.rwth-aachen.de, username: fkt_qis-office@informatik.rwth-aachen.de }
    ut:         { host: outlook.office365.com, username: unruh@ut.ee, auth: xoauth2 }
    # No folder is skipped (user decision 2026-11-18): Spam and Trash are synced too.
  datasets:
    private: { name: "Mail – privat",
               sources: [ { account: unruh-de },
                          { account: centroid, folders: ["unruh-de", "unruh-de/**"] } ] }
    rwth:    { name: "Mail – RWTH", sources: [ { account: rwth }, { account: qis-office } ] }
    ut:      { name: "Mail – UT",   sources: [ { account: ut } ] }

# documents: …, zulip: …   (later commands)
```

- Each command validates only its own section plus `ragflow`. Unknown top-level sections
  are allowed; unknown keys inside a known section are errors.
- **Datasets and accounts are separate layers.** Any account or folder can go to any
  dataset, and extending this is a config edit.
- Datasets live in the API key owner's **own** workspace (agentic chat breaks on
  team-shared datasets, §9). They are found by name. `--create` creates a missing one.
- **A dataset belongs to the feeder.** The feeder may delete any document in it that it
  does not recognise.
- The test config (`test/config.yaml`) points at the local Dovecot and the sandbox.

## 5. Credentials

- Resolution order:
  1. the keyring;
  2. an optional file;
  3. an interactive prompt (TTY only), whose answer is then stored in the keyring.
- `--reauth` re-asks for stored secrets.
- Microsoft 365 (UT) uses OAuth2 XOAUTH2 (`src/shared/oauth.ts`, decided at milestone 6):
  - **Client**: Thunderbird's public client ID by default (no Azure app registration;
    tenants that allow Thunderbird allow it); `oauth.client_id` / `oauth.tenant`
    override it. Scopes `https://outlook.office.com/IMAP.AccessAsUser.All offline_access`.
  - **First login**: `mail login -a <account>` (or the first sync on a terminal).
    Browser only: authorization code + PKCE with a loopback redirect
    `http://localhost:<random port>`; the URL is also printed. No device-code flow
    (often blocked by tenants). `login_hint` preselects the account. Ctrl-C aborts;
    times out after 5 minutes.
  - **Refresh token in the keyring**, key `oauth:<host>:<username>` (override:
    `oauth.token_key`). Rotated tokens are written back before use.
  - The access token lives only in memory and is refreshed when <5 min remain
    (connections opened late in a long run). One refresh is shared by concurrent
    connections.
  - Without a terminal, a missing or revoked login is an error that names `mail login`.
    `--reauth` asks whether to keep the stored login.
  - Tested against a fake provider, and end to end with Dovecot checking tokens by
    introspection. Whether Microsoft accepts the loopback redirect for Thunderbird's
    client ID is only verified by the first real login.
- Secrets are never logged.
- Detailed design (keyring service and key names, token storage location) is decided at
  milestone 1/6. The user wants the same *behaviour* as before; whether to keep the old
  keyring entry names (so stored passwords keep working) is a question to ask then.

## 6. The `mail` command

### 6.1 Subcommands

```
mail sync [--full] [--dataset D…] [--dry-run] [--create] [--limit N]
          [--parallelism N] [--allow-large-deletion] [--reauth] [--verbose] [-c config]
mail status [--dataset D…] [--skipped]   # documents per dataset, parse progress, cursor state
mail login --account A…          # OAuth2 sign-in (auth: xoauth2), then a test IMAP login
mail show <doc> [--chunks]       # print a RAGFlow document: metadata, stored file, chunks
                                 #   (<doc>: web-UI URL, <dataset>/<doc> id, doc id or Message-ID)
mail render <file.eml>           # print the generated document; for debugging
```

- `--dry-run` shows what would be added, updated and deleted, without changing
  anything. It also works for a dataset that does not exist yet (with `--create`): the
  plan is shown as if the dataset were empty.
- `--account`, `--folder` and `--since` from the first plan are **not implemented**. The
  config's folder rules and `--limit` cover the need so far; they can be added if a
  real run shows they are needed.
- **Deletion safety**: a full sync refuses to delete more than max(50, 10 % of the
  dataset) documents unless `--allow-large-deletion` is given. A mistake in the folder
  rules therefore cannot empty a dataset.
- **Lock**: one run per dataset at a time (lock file next to the cursor; a stale lock
  from a dead process is taken over).

### 6.2 One mail → one document (our own parser)

Each mail becomes a **Markdown document with its inline images embedded**:

```
# <Subject>

From: Anna Beispiel <anna@example.org>
To: Bob Muster <bob@example.org>
Cc: …
Date: 2026-11-02 10:00 +0100
Link: [open mail](<mail-link URL>)
Attachments: raumplan.pdf, daten.zip (3 files), skizze.tex (not indexed)

<body as Markdown; inline images as data: URIs>
```

- **Header block**: Subject, From, To, Cc, Date and the mail-link. These are what search
  needs to see, because metadata is not indexed (§7). Display names stay in the text.
- **Body**:
  - `text/html` → Markdown (via turndown);
  - otherwise `text/plain`;
  - whitespace normalised.
- **Quoted history** (earlier mails quoted at the end of a reply). Setting `quotes:` per
  dataset:
  - `trim-if-parent-known` (default): trim only if the mail replied to (`In-Reply-To`)
    **is or will be indexed in this dataset**, i.e. it is already in RAGFlow *or* in
    one of the dataset's IMAP source folders. Otherwise, or without `In-Reply-To`, keep
    the whole quote. Mails you were added to late, whose history exists only as a
    quote, are therefore not lost.
    - The sync gets the server-side set of Message-IDs before uploading anything: a
      full sync lists all of them anyway; an incremental sync fetches the headers of
      all new mails first.
    - So the order of processing (Sent before Inbox, a first import, …) does not
      matter.
    - Small risk: the parent is on the server but fails to upload. Then the reply is
      trimmed while the parent is not yet indexed. The failed mail is retried on the
      next run (the cursor does not advance past it).
  - `trim`: always trim.
  - `keep`: never trim.

  When trimming, an **excerpt of the direct parent** stays, so short replies ("ok, at
  3pm") remain understandable and findable:
  - only the top quote level (the mail replied to, not older ancestors), from its
    start, cut at a line or sentence boundary;
  - marked as an excerpt, with the attribution line;
  - **adaptive length**: target 800 characters for own text plus excerpt, excerpt at
    least 200 and at most 1000 characters (configurable). Reply and excerpt then land in
    the same chunk.

  Interleaved replies (own text between quotes) are never trimmed. Forwarded mails are
  content, not quotes, and are never trimmed.
- Mails are rendered once. If the parent arrives later, the reply keeps its full quote
  (duplication, not loss).
- **Inline images** (`cid:` parts referenced from the HTML) are embedded as `data:`
  URIs. RAGFlow's Markdown parser extracts them, and with **vision enhancement** enabled
  on the dataset, qwen3-vl describes them. They are **not** separate documents.
  - Vision enhancement is off by default; it is configured and verified on the sandbox at
    milestone 2.
  - Tiny images (tracking pixels, spacers, logos under a size threshold) are dropped.
- **Remote images are always removed** (alt text kept). Otherwise RAGFlow's parser would
  fetch them from the server, which means tracking pixels. Remote links (`<a href>`) stay
  as text.
  - Verified in the RAGFlow v1.0.0 source: only the **HTML and Markdown parsers** fetch
    remote images from document content. PDF, Office, EPUB and text never do. There is
    no setting to turn the fetching off.
  - Blocking RAGFlow's network access is not an option, because chat features such as
    web search need it.
  - Therefore **one shared final pass at the point of upload** (`src/shared/ragflow`,
    applied by `Dataset.upload` to every `.md/.markdown/.mdx/.html/.htm` file):
    - every image whose source is not a `data:` URI is replaced by its alt text;
    - covered forms: Markdown inline and reference-style images, and `<img>` /
      `<source>` / … tags;
    - Markdown is parsed with a real CommonMark parser, not regular expressions;
    - only the affected spans are changed, and other bytes (and the charset) stay as
      they were.
  - This covers our own mail documents (a plain-text mail can literally contain
    `![x](https://…)`), HTML/Markdown attachments, and later commands.
  - Observed on the sandbox (2026-11-18): RAGFlow did **not** actually load a remote
    Markdown image (with or without vision enhancement). The cause is unknown; possibly
    the pod has no outbound internet access. The pass stays as protection in case
    that changes. `test/sandbox/remote-images.sandbox.test.ts` reports the server's
    behaviour on every run.
- **Name**: `YYYY-MM-DD <subject> — <sender name>.md`, truncated. RAGFlow weights the
  document name in full-text search.
- **Forwarded mails** (`message/rfc822` parts) are rendered inline as a quoted section
  with their own mini-header.

### 6.3 Attachments → separate documents

Every real attachment (not inline images) is listed in the mail's `Attachments:` line,
with a note on what happened to it (`daten.zip (3 files indexed)`, `setup.exe (not
indexed)`, `big.pdf (too large, not indexed)`). In addition (`src/mail/attachments.ts`):

- **Supported by RAGFlow** (by extension: PDF, Office, CSV, JSON, HTML, Markdown, text and
  code, EPUB, `.msg`, images, audio; no video): uploaded as the original file. Name:
  `<filename without ext> (<date> <subject>).<ext>`.
- **Other text formats** (`.tex`, `.bib`, `.ics`, `.vcf`, `.log`, `.xml`, `.yml`, …,
  or any `text/*` part): uploaded with an extra `.txt` suffix (`paper.tex (…).txt`),
  so their content is searchable.
- **Archives**: ZIP, tar and tar.gz are unpacked by the feeder; members are handled like
  attachments (recursively) and named `daten.zip › dir › file (…).ext`.
  - Limits (per dataset): nesting depth 2, 200 members, 200 MB unpacked. They are checked
    against the declared sizes before decompressing (zip bomb protection).
  - Damaged or encrypted archives, and 7z/RAR, are only listed.
- **Attached mails** (`.eml`, `message/rfc822`): rendered like a mail (quotes kept, their
  own attachments only listed) and uploaded as `.md`. Outlook `.msg` goes to RAGFlow
  as is (it has a parser for it).
- **Skipped**: images below `min_image_bytes` (logos; not even listed), files over
  `attachments.max_bytes` (default 20 MB), exact duplicates within one mail.
- **Order: attachments first, the mail document last.** An existing mail document thus
  means "complete". Each attachment has an `attachment_id` (parent Message-ID + content
  hash), so a retried mail skips attachments already uploaded.
- **Rejected by RAGFlow** (an application error, not a network error): the attachment is
  skipped with a warning, and the mail is still indexed. Otherwise one broken file would
  block the cursor forever. Such errors can also be temporary, so the mail document
  records the skipped attachments (`skipped_attachments`: their content hashes) and
  every full sync retries them, dropping the ones that now succeed. The sync summary
  lists the skipped files; `mail status --skipped` lists affected mails.
- Attachment documents follow their mail: location metadata is updated with it, and a
  full sync deletes them together with it, or as duplicates.
- Config: `mail.datasets.<key>.attachments: {enabled, max_bytes, archive_max_depth,
  archive_max_members, archive_max_total_bytes}`.

### 6.4 Metadata (`meta_fields`)

Mail documents:

| Field | Type | Content |
|---|---|---|
| `kind` | string | `"mail"` |
| `message_id` | string | bare Message-ID; if missing: `generated:<sha256 of raw mail>` |
| `in_reply_to` | list | bare ids |
| `references` | list | bare ids |
| `thread_id` | string | best effort: first `References` id, else `In-Reply-To`, else own id. No merging of threads. |
| `date` | string | `YYYY-MM-DD` (the only form RAGFlow's date filters handle) |
| `datetime` | string | full ISO 8601 in UTC (`2026-11-02T09:00:00Z`), for exact ordering |
| `from` | string | address only, lowercase |
| `to`, `cc` | list | addresses only, lowercase |
| `account` | list | config account ids where the mail was seen |
| `folder` | list | `<account>/<folder>` where the mail was seen |
| `flags` | list | e.g. `seen`, `flagged`, `answered` |
| `list_id` | string | `List-Id` header, if any |
| `attachments` | list | filenames (all, including not indexed ones) |
| `source_url` | string | mail-link (via the `mail-link` package) |

Attachment documents:
- `kind: "attachment"`, `attachment_id` (parent Message-ID + content hash) and `parent_message_id`;
- `filename`, `content_type` and `sha256`;
- copied from the parent mail: `thread_id`, `date`, `datetime`, `from`, `account`,
  `folder`, `flags`, `source_url`. The location fields (`account`, `folder`, `flags`)
  follow the mail's on every sync, so a chat filter on them finds the attachments too.

Constraints (verified in the v1.0.0 code):
- **Lists are fine**: filters match each element separately (`=`, `in`, `contains`, …).
  `≠` and `not in` are unreliable on lists.
- On saving, list elements are split at `,` `;` `|`. That is why addresses are stored
  without display names.
- Updating metadata does **not** re-embed (it only writes the metadata index), so flag
  changes are cheap.

### 6.5 Sync: two modes, RAGFlow is the source of truth

What is in RAGFlow, and its `meta_fields`, is the truth about which mails are indexed.
There is no local database of documents. The only local file is a small **cursor file**
per dataset. It records how far incremental sync has read, nothing more.

**Cursor file**: `~/.cache/rag/mail/<dataset>.json` (configurable). It is a pure
cache: if it is wiped, the next run is a full one.
- *Content:* per account/folder, the `UIDVALIDITY` and the highest UID whose mail is
  completely processed.
- *Writes:* atomic (temp file + rename).
- *How it advances:* only past mails that are fully done. With parallel workers, it moves
  to the highest UID below which everything is finished.
- **Full sync never reads it.** It writes a new one from scratch at the end of a
  successful run.
- **Missing file**: the sync runs as a full sync (with a message saying so).
- **Corrupt or unreadable file**: error, with the hint that `mail sync --full` rebuilds
  it.
- **Folder not in the file** (newly configured), or **`UIDVALIDITY` changed**: that
  folder is read completely. Message-IDs already in the dataset are skipped.

The two modes:

- **Incremental** (default):
  - Per folder, fetch `UID > cursor`. That includes mails moved into the folder, because
    they get new UIDs.
  - Skip Message-IDs that already exist in the dataset. If this folder or account is new
    for that mail, only PATCH `folder`/`account`.
  - Which Message-IDs exist is looked up by metadata filter, for just the mails seen
    (and their parents), in batches of 50: a few requests instead of listing the
    whole dataset (minutes on 36k documents). Two exceptions list every document
    instead: more than 2,000 Message-IDs to look up, and RAGFlow's metadata filters
    being unreliable (unpatched server, §7). The latter is checked at the start of
    every incremental run with two counts: unpatched RAGFlow reports at least
    `total − 10,000` documents "without metadata", a patched one only real leftovers.
  - Never deletes. Flag changes and removals are only picked up by a full sync.
- **Full** (`--full`):
  - List every mail (UID, Message-ID, flags) in every source folder of the dataset, plus
    every document in the dataset.
  - Add what is missing.
  - PATCH metadata that differs (flags, folders).
  - Delete documents whose mail is gone. Also delete documents the feeder does not
    recognise (e.g. no valid `kind`/`message_id`, or left half-done by an aborted run).

**Processing is streamed, one mail at a time**, with `parallelism` workers (default 4):
fetch → render → upload → set metadata → trigger parsing. The mail is done at that point.
The number of workers is set by `mail.parallelism` in the config file (default 4). It can
be overridden per run with `--parallelism N`.
**Ctrl-C:**
- **First Ctrl-C = graceful stop.** No new mails are started. The mails in flight are
  finished completely (upload, metadata, parse request), the cursor is written, and the
  run ends with a summary. Nothing half-done is left on the server.
  During listing or comparing, the run ends at once without changing anything.
- **Second Ctrl-C = hard abort.** Leftovers are handled by the repair step below.
  SIGINTs within 1 s of the first count as the same key press: `npm run` and `tsx`
  relay the terminal's signal, so one press arrives several times (seen in the first
  real run).
- **Progress:** phase messages, then a status line (in place on a terminal, every 30 s
  otherwise) with mails done, attachments, failures and an estimate of the time left.
  The cursor is also saved every minute during the run, so a hard abort costs at most a
  minute of listing progress.
- This is a general mechanism (a shared "stop requested" signal that long-running work
  checks between units), so it lives in `src/shared/` and later commands reuse it.

**A hard abort loses at most the `parallelism` mails in flight.** The cursor only advances
past finished mails, so the next run processes those mails again.

**Upload is not atomic.** RAGFlow's upload call takes no metadata, so a mail needs three
calls: upload, set `meta_fields`, start parsing. An abort can therefore leave a document
without metadata, or one that was never parsed. **Every run (incremental and full) starts
with a repair step**, working from the listing of all documents where the sync makes
one anyway (one walk through the dataset per run, not three), else from the filters
`return_empty_metadata` and `run=UNSTART` (only used where they are reliable):
1. delete documents without metadata (decided by each document's listed `meta_fields`,
   never by the filter's answer alone, which is wrong on unpatched servers, §7);
2. start parsing for documents that were never started (status `UNSTART`).

The mail document is uploaded after its attachments (§6.3).

The command does not wait for RAGFlow to finish parsing. `mail status` shows progress.
Errors are isolated per mail and summarised at the end; the exit code is non-zero if
anything failed.

## 7. Facts about RAGFlow v1.0.0 the design relies on

- **Metadata is not indexed.** Full-text and vector search see only the document text.
  So anything to be found by search must be in the text; metadata is for filtering,
  navigation and citations.
- **Hybrid search is keyword-gated** (vector hits are filtered by the full-text match),
  hence the cross-language settings (§8).
- **Agentic chat breaks on datasets owned by another workspace**: its tools use the chat
  owner's index. Naive mode, `/retrieval` and MCP are fine.
- **Chat citations show only the document name** and RAGFlow's own preview, not a URL.
  The mail-link reaches the user in two ways: through the chunk text (header block), and
  through `reference_metadata` (§8), which lets the model see `source_url` and cite it.
- **Dates in filters**: only `YYYY-MM-DD` values compare as dates (hence `date` and
  `datetime`).
- **Vision enhancement** (verified 2026-11-18): the dataset's `parser_config` needs
  `{"Parser:HipSignsRhyme": {"enable_vision_enhancement": true}}` (the parser component
  id of the built-in general pipeline). With no `vlm.llm_id`, the account's default
  vision model is used. The description is put into the chunk text, and the image is
  attached to the chunk.
- **Citations** (verified 2026-11-18): with `prompt_config.reference_metadata =
  {include: true, fields: [...]}`, every reference chunk carries `document_metadata`
  and the model sees it. Asked for it, the model writes the correct mail-link. By
  default it cites as `[ID:n]`, whose popover shows the chunk text, including the
  `Link:` line.
- **API quirks**:
  - dataset creation needs `parse_type: 1` and `parser_id`;
  - model/provider settings need the web session, not the API key.
  - **Metadata filters break beyond 10,000 documents** (seen 2026-11-18 on the real
    dataset, 14,124 documents): `return_empty_metadata` reported exactly the 4,124
    beyond 10,000 as "without metadata", and an exact `message_id` filter found none
    of 5 sampled documents among them. Cause (found in the source, 2026-11-24): every
    metadata filter, document-list and chat-side alike, is built from one
    Elasticsearch query with a hard-coded `size: 10000`
    (`SearchMetadataByKBs(…, 10000)`), so RAGFlow only ever sees 10,000 metadata
    records. Still so on `main` (2026-11-23).
    Fix: our patch to RAGFlow's Elasticsearch engine (pages with `search_after`;
    tested against Elasticsearch 8.11.3 with 12,345 records), deployed on our
    server 2026-11-24; `mail status` then showed 0 without metadata on rwth.
    Consequences: a full sync lists all documents (the plain listing returns each
    page's `meta_fields` correctly); an incremental sync uses metadata lookups only
    after checking the filters are reliable (§6.5), so an unpatched server costs
    time, never duplicates; and **chat-side metadata filters (§8) need the patch** on
    datasets beyond 10,000 documents.
  - Document names: limit 255 characters (not bytes); duplicates get `(1)` appended;
    `"` arrives as `%22` (fetch's multipart encoding). See `src/shared/ragflow/names.ts`.
- **Not used: RAGFlow's built-in `.eml` parser.** Tested in the sandbox:
  - HTML-only mails lose their body;
  - attachments are merged into the mail's document;
  - images are dropped;
  - headers like Message-ID are discarded.
- **Not used: RAGFlow's built-in IMAP connector.** It stores subject + body only, with no
  metadata.

## 8. Chat setup

For the user's assistants, tried first on the sandbox:
- **cross-language search** with German + English;
- a prompt instruction to search in both languages and to answer in the question's
  language;
- **`reference_metadata: {include: true, fields: [source_url, from, date, …]}`**, plus a
  prompt instruction to cite mails with their `source_url`;
- the result is written up as a short how-to, or as a small command if the API covers all
  of it.

## 9. Testing (never real mail)

- **Unit tests** on hand-written fake `.eml` fixtures. Cases:
  - plain, HTML-only and multipart mails; RFC 2047 umlauts;
  - inline `cid:` images, tracking pixels, remote images;
  - Outlook/Thunderbird/Gmail quoting; forwarded mails;
  - zip attachments, unsupported types, a missing Message-ID.
- **IMAP integration**: a local Dovecot in the dev container, seeded from the fixtures.
  Tests cover:
  - incremental and full sync, abort mid-run then re-run;
  - flag change, a mail moved between folders, a deleted mail;
  - the same mail in two accounts of one dataset.
- **End-to-end** only against the sandbox account, in a throwaway dataset that is deleted
  afterwards. It checks upload, metadata, filters (date range, `references contains …`),
  retrieval of image descriptions, and that a re-run changes nothing.

## 10. Milestones

1. **Scaffold + shared core**:
   - package, lint boundaries, tests;
   - `shared/config`, `shared/secrets`, `shared/ragflow`, with a sandbox smoke test.
2. **Render**: fixtures → Markdown + metadata (`mail render`). Upload a few to the sandbox
   and verify inline images with vision enhancement, filters, and how citations look.
3. **IMAP**: Dovecot test server, connection, folder rules, listing, fetching.
4. **Sync**: `mail sync` (incremental/full, streamed, abortable),
   `--dry-run`, `status`.
5. **Attachments and archives** (§6.3).
6. **OAuth2** for UT. Unit-tested with a mocked token endpoint; the real login is done by
   the user. *Done*: see §5.
7. **First real run (user)**: one dataset, `--dry-run --create`, then `--create --limit 50`
   (`--since` is not implemented; the limit takes the oldest new mails per folder order).
   Check in RAGFlow and the chat, then run the full history, then the other datasets.
8. **Chat setup** (§8).

## 11. Open points / risks

- **"Does this Message-ID already exist?"** Verified on the sandbox (2026-11-17):
  - `GET /datasets/{id}/documents?metadata={"message_id":["<a>","<b>"]}` returns
    exactly the matching documents. Values within a key are OR-ed, keys are AND-ed, and
    matching is exact.
  - So several IDs can be checked per request.
  - The similar-looking `metadata_condition` query parameter is validated but **ignored**
    by this endpoint.
  - Risk: the server loads the whole dataset's metadata for each such request
    (`handler/document.go` `applyDocumentMetadataFilter`). Speed on large datasets must
    be measured. If it is too slow, discuss with the user before choosing an
    alternative.
- **Volume**: tens of thousands of documents per dataset; upload/parse throughput and
  listing speed for a full sync need watching.
- **Long mails**: later chunks lose the header context. Check whether name weighting is
  enough; otherwise a larger chunk size for mail datasets.
- **Vision enhancement** cost and speed on ghost for mails with many images.
- **Quote trimming** heuristics: tune on fixtures; false trimming loses content.
- **Encrypted mail** (S/MIME/PGP): skipped, with a note in the text. Signatures are
  ignored.
- **Calendar invites** (`.ics`): handled as text attachments unless fixtures suggest more.
