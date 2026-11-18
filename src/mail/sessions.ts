/**
 * IMAP connections for a sync run.
 *
 * One IMAP connection runs one command at a time, and fetching a message means
 * "select folder, then fetch", which must not interleave with another worker's
 * select. So every worker borrows a connection exclusively. Connections are
 * opened lazily per account (at most `parallelism` per account) and reused.
 */
import { OAuthSession } from "../shared/oauth.ts";
import type { Secrets } from "../shared/secrets.ts";
import type { StopSignal } from "../shared/stop.ts";
import { type AccountConfig, oauthClient, oauthTokenKey, passwordRef } from "./config.ts";
import { type ImapCredential, ImapSession } from "./imap.ts";

/** Opens a logged-in session for an account (injected so tests can use a local server). */
export type SessionFactory = (accountId: string) => Promise<ImapSession>;

/** The OAuth2 login of an `auth: xoauth2` account. */
export function accountOAuth(accountId: string, account: AccountConfig, secrets: Secrets, stop?: StopSignal): OAuthSession {
  return new OAuthSession(oauthClient(account), {
    secrets,
    tokenKey: oauthTokenKey(account),
    label: `${account.username} at ${account.host} (${accountId})`,
    ...(stop ? { stop } : {}),
  });
}

/** The real factory: credentials from the keyring/file/prompt or OAuth2, then connect. */
export function sessionFactory(accounts: Record<string, AccountConfig>, secrets: Secrets, stop?: StopSignal): SessionFactory {
  const credentials = new Map<string, Promise<ImapCredential>>();
  const logins = new Map<string, OAuthSession>();
  return async (accountId) => {
    const account = accounts[accountId];
    if (!account) throw new Error(`unknown account "${accountId}"`);
    if (account.auth === "xoauth2") {
      // One login per account; it refreshes the access token when needed (connections opened late in a long run).
      let login = logins.get(accountId);
      if (!login) {
        login = accountOAuth(accountId, account, secrets, stop);
        logins.set(accountId, login);
      }
      return ImapSession.connect(account, { accessToken: await login.accessToken() });
    }
    // Ask for each password once, even if several connections open at the same time.
    let credential = credentials.get(accountId);
    if (!credential) {
      credential = secrets
        .get(passwordRef(account), `IMAP password for ${account.username} at ${account.host} (${accountId})`)
        .then((password) => ({ password }));
      credentials.set(accountId, credential);
    }
    return ImapSession.connect(account, await credential);
  };
}

export class SessionPool {
  private readonly idle = new Map<string, ImapSession[]>();
  private readonly all: ImapSession[] = [];
  private readonly count = new Map<string, number>();
  private readonly waiting = new Map<string, { resolve: (s: ImapSession) => void; reject: (err: unknown) => void }[]>();

  constructor(
    private readonly open: SessionFactory,
    private readonly maxPerAccount: number,
  ) {}

  /** Run `fn` with an exclusively borrowed session for `accountId`. */
  async with<R>(accountId: string, fn: (session: ImapSession) => Promise<R>): Promise<R> {
    const session = await this.acquire(accountId);
    try {
      return await fn(session);
    } finally {
      this.release(accountId, session);
    }
  }

  async closeAll(): Promise<void> {
    await Promise.all(this.all.map((s) => s.close()));
    this.all.length = 0;
    this.idle.clear();
  }

  private async acquire(accountId: string): Promise<ImapSession> {
    // Idle connections may have died meanwhile (servers drop them after a few minutes).
    for (let free = this.idle.get(accountId)?.pop(); free; free = this.idle.get(accountId)?.pop()) {
      if (free.usable) return free;
      this.discard(accountId, free);
    }
    const n = this.count.get(accountId) ?? 0;
    if (n < this.maxPerAccount) {
      this.count.set(accountId, n + 1);
      try {
        const session = await this.open(accountId);
        this.all.push(session);
        return session;
      } catch (err) {
        this.count.set(accountId, (this.count.get(accountId) ?? 1) - 1);
        throw err;
      }
    }
    return new Promise((resolve, reject) => {
      const queue = this.waiting.get(accountId) ?? [];
      queue.push({ resolve, reject });
      this.waiting.set(accountId, queue);
    });
  }

  private release(accountId: string, session: ImapSession): void {
    const next = this.waiting.get(accountId)?.shift();
    if (!session.usable) {
      // A broken connection is replaced by a fresh one for whoever waits next.
      this.discard(accountId, session);
      if (next) this.acquire(accountId).then(next.resolve, next.reject);
    } else if (next) next.resolve(session);
    else {
      const list = this.idle.get(accountId) ?? [];
      list.push(session);
      this.idle.set(accountId, list);
    }
  }

  /** Forget a dead session, freeing its slot for a new connection. */
  private discard(accountId: string, session: ImapSession): void {
    this.count.set(accountId, (this.count.get(accountId) ?? 1) - 1);
    const i = this.all.indexOf(session);
    if (i >= 0) this.all.splice(i, 1);
    void session.close();
  }
}
