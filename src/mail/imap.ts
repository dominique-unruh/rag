/**
 * Read-only IMAP access for the sync (built on imapflow).
 *
 * Everything here is strictly read-only: folders are opened with EXAMINE
 * (`readOnly`) and messages are fetched with BODY.PEEK, so the sync never
 * marks mail as read or changes anything on the server.
 *
 * Folder paths come in two spellings: the server's own `path` (with its
 * hierarchy separator, used for IMAP commands) and the "/"-separated `name`
 * used in the config and in metadata (see folders.ts).
 */
import { ImapFlow, type FetchMessageObject } from "imapflow";
import type { AccountConfig } from "./config.ts";
import { displayPath } from "./folders.ts";
import { messageIds } from "./parse.ts";

/** Credentials for one login: a password, or an OAuth2 access token (XOAUTH2). */
export type ImapCredential = { password: string } | { accessToken: string };

export interface FolderInfo {
  /** Server path, for IMAP commands. */
  path: string;
  /** "/"-separated path, for config matching and metadata. */
  name: string;
  /** RFC 6154 special use (`\Sent`, `\Junk`, …), if the server reports one. */
  specialUse: string | undefined;
}

export interface FolderState {
  /** Changes when the server renumbers the folder; UIDs are only valid together with it. */
  uidValidity: string;
  /** The next UID the server will assign (every existing UID is smaller). */
  uidNext: number;
  /** Number of messages. */
  exists: number;
}

/** What the sync needs to know about a message without downloading it. */
export interface MessageSummary {
  uid: number;
  /** Bare Message-ID, if the message has one. */
  messageId: string | undefined;
  /** Bare In-Reply-To ids. */
  inReplyTo: string[];
  flags: string[];
}

/** An open, logged-in IMAP connection to one account. */
export class ImapSession {
  /** Set once the connection broke (e.g. the server's idle timeout); the session is then useless. */
  private broken = false;

  private constructor(
    private readonly client: ImapFlow,
    /** Account label for error messages. */
    readonly label: string,
  ) {
    // imapflow reports a dropped connection (idle timeout, reset) as an 'error'
    // event; without a listener Node would crash the whole process. The command
    // in flight, if any, fails on its own; we only remember that the session is dead.
    client.on("error", () => {
      this.broken = true;
    });
    client.on("close", () => {
      this.broken = true;
    });
  }

  /** False once the connection is gone; such a session must be discarded, not reused. */
  get usable(): boolean {
    return !this.broken && this.client.usable;
  }

  /** Connect and log in. Throws with the server's reason if login fails. */
  static async connect(account: AccountConfig, credential: ImapCredential): Promise<ImapSession> {
    const tls = account.security === "tls";
    const auth =
      "accessToken" in credential
        ? { user: account.username, accessToken: credential.accessToken }
        : {
            user: account.username,
            pass: credential.password,
            // Some servers (RWTH) reject LOGIN but accept AUTHENTICATE PLAIN.
            ...(account.auth === "plain" ? { loginMethod: "AUTH=PLAIN" } : {}),
            ...(account.auth === "login" ? { loginMethod: "LOGIN" } : {}),
          };
    const client = new ImapFlow({
      host: account.host,
      port: account.port ?? (tls ? 993 : 143),
      secure: tls,
      // With "starttls" the upgrade is mandatory, so credentials never travel in clear text.
      ...(account.security === "starttls" ? { doSTARTTLS: true } : {}),
      auth,
      logger: false,
      // Without this, imapflow would IDLE in the background between our commands.
      disableAutoIdle: true,
    });
    const label = `${account.username}@${account.host}`;
    // Errors while connecting also come as events; connect() rejects with them anyway.
    const ignore = () => undefined;
    client.on("error", ignore);
    try {
      await client.connect();
    } catch (err) {
      throw new Error(`IMAP login to ${label} failed: ${describeError(err)}`, { cause: err });
    } finally {
      client.off("error", ignore);
    }
    return new ImapSession(client, label);
  }

  /** All folders that can hold messages (\Noselect containers are skipped). */
  async listFolders(): Promise<FolderInfo[]> {
    const list = await this.client.list();
    return list
      .filter((f) => !hasFlag(f.flags, "\\Noselect") && !hasFlag(f.flags, "\\NonExistent"))
      .map((f) => ({ path: f.path, name: displayPath(f.path, f.delimiter), specialUse: f.specialUse }));
  }

  /** Open a folder read-only and report its state. */
  async openFolder(path: string): Promise<FolderState> {
    const box = await this.client.mailboxOpen(path, { readOnly: true });
    return { uidValidity: box.uidValidity.toString(), uidNext: box.uidNext, exists: box.exists };
  }

  /**
   * Summaries of all messages in the open folder, or only those with
   * UID > `afterUid`. Sorted by UID. Downloads only headers and flags.
   */
  async listMessages(path: string, afterUid = 0): Promise<MessageSummary[]> {
    const box = await this.openFolder(path);
    if (box.exists === 0) return [];
    // Deliberately no shortcut via UIDNEXT: it is only informational, and some
    // servers report it inaccurately. Asking for the actual UIDs is one round trip.
    const messages = await this.client.fetchAll(`${afterUid + 1}:*`, { uid: true, flags: true, envelope: true }, { uid: true });
    return messages
      // "N:*" always includes the highest UID, even if it is below N.
      .filter((m) => m.uid > afterUid)
      .map(toSummary)
      .sort((a, b) => a.uid - b.uid);
  }

  /** The raw RFC 5322 bytes of one message, or undefined if it no longer exists. */
  async fetchRaw(path: string, uid: number): Promise<Uint8Array | undefined> {
    await this.openFolder(path);
    const msg = await this.client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
    if (!msg || !msg.source) return undefined;
    return new Uint8Array(msg.source);
  }

  async close(): Promise<void> {
    try {
      await this.client.logout();
    } catch {
      // Already disconnected; nothing to clean up.
    }
  }
}

function toSummary(m: FetchMessageObject): MessageSummary {
  return {
    uid: m.uid,
    messageId: messageIds(m.envelope?.messageId)[0],
    inReplyTo: messageIds(m.envelope?.inReplyTo),
    // \Recent only means "new in this session"; it says nothing about the mail.
    flags: [...(m.flags ?? [])].filter((f) => f.toLowerCase() !== "\\recent"),
  };
}

function hasFlag(flags: Set<string>, flag: string): boolean {
  for (const f of flags) if (f.toLowerCase() === flag.toLowerCase()) return true;
  return false;
}

/** imapflow errors carry the server's reply in extra fields; surface it without credentials. */
function describeError(err: unknown): string {
  const e = err as { message?: string; responseText?: string; authenticationFailed?: boolean };
  if (e.authenticationFailed) return `authentication failed${e.responseText ? ` (${e.responseText})` : ""}`;
  return e.responseText ?? e.message ?? String(err);
}
