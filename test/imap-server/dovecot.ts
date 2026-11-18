/**
 * A throwaway Dovecot IMAP server for integration tests.
 *
 * Runs unprivileged (as the current user, on a free localhost port, no TLS)
 * with all state in a fresh temp directory, so every test file gets its own
 * clean server. Only fake mail ever goes in here.
 *
 * The hierarchy separator is Dovecot's maildir default ".", deliberately not
 * "/", so the code under test must handle server-specific separators.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { ImapFlow } from "imapflow";

export interface TestUser {
  user: string;
  password: string;
}

export interface Dovecot {
  host: string;
  port: number;
  users: TestUser[];
  /** Log in as `user` with a raw ImapFlow client (for seeding and inspecting). */
  client(user: string): Promise<ImapFlow>;
  stop(): Promise<void>;
}

const DOVECOT = "/usr/sbin/dovecot";

export interface DovecotOptions {
  /**
   * Also accept XOAUTH2 logins, checking the bearer token by POSTing
   * `token=<token>` to this URL (OAuth2 token introspection, RFC 7662). It must
   * answer `{"active": true, "username": "<user>"}` for a valid token.
   */
  oauth2IntrospectionUrl?: string;
}

/** Start a server with the given users (each gets an empty INBOX plus Sent/Trash/Spam). */
export async function startDovecot(users: TestUser[], options: DovecotOptions = {}): Promise<Dovecot> {
  const dir = mkdtempSync(path.join(tmpdir(), "dovecot-test-"));
  for (const sub of ["run", "state", "home"]) mkdirSync(path.join(dir, sub));
  const oauth = options.oauth2IntrospectionUrl;
  if (oauth) {
    writeFileSync(
      path.join(dir, "oauth2.conf.ext"),
      `introspection_mode = post\nintrospection_url = ${oauth}\nusername_attribute = username\nactive_attribute = active\nactive_value = true\n`,
    );
  }
  const oauthPassdb = oauth ? `passdb {\n  driver = oauth2\n  mechanisms = xoauth2\n  args = ${dir}/oauth2.conf.ext\n}\n` : "";
  const port = await freePort();
  const me = userInfo();
  // Dovecot hands its sockets to this group; an unprivileged user can only use its own.
  const group = execFileSync("id", ["-gn"], { encoding: "utf8" }).trim();
  writeFileSync(path.join(dir, "passwd"), users.map((u) => `${u.user}:{PLAIN}${u.password}\n`).join(""));
  writeFileSync(
    path.join(dir, "dovecot.conf"),
    `base_dir = ${dir}/run
state_dir = ${dir}/state
log_path = ${dir}/dovecot.log
protocols = imap
listen = 127.0.0.1
ssl = no
disable_plaintext_auth = no
auth_mechanisms = plain login${oauth ? " xoauth2" : ""}
default_internal_user = ${me.username}
default_internal_group = ${group}
default_login_user = ${me.username}
${oauthPassdb}passdb {
  driver = passwd-file
  args = scheme=PLAIN username_format=%u ${dir}/passwd
}
userdb {
  driver = static
  args = uid=${me.uid} gid=${me.gid} home=${dir}/home/%u
}
mail_location = maildir:~/Maildir
namespace inbox {
  inbox = yes
  mailbox Sent {
    special_use = \\Sent
    auto = create
  }
  mailbox Trash {
    special_use = \\Trash
    auto = create
  }
  mailbox Spam {
    special_use = \\Junk
    auto = create
  }
}
service imap-login {
  chroot =
  inet_listener imap {
    port = ${port}
  }
  inet_listener imaps {
    port = 0
  }
}
service anvil {
  chroot =
}
`,
  );

  const proc: ChildProcess = spawn(DOVECOT, ["-F", "-c", path.join(dir, "dovecot.conf")], { stdio: "ignore" });
  await waitForPort(port, proc);

  return {
    host: "127.0.0.1",
    port,
    users,
    async client(user) {
      const u = users.find((x) => x.user === user);
      if (!u) throw new Error(`unknown test user ${user}`);
      const client = new ImapFlow({ host: "127.0.0.1", port, secure: false, auth: { user: u.user, pass: u.password }, logger: false });
      await client.connect();
      return client;
    },
    async stop() {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Append raw mails to a folder (creating it if needed); returns their UIDs. */
export async function seed(
  server: Dovecot,
  user: string,
  folder: string,
  mails: { raw: Uint8Array | string; flags?: string[]; date?: Date }[],
): Promise<number[]> {
  const client = await server.client(user);
  try {
    if (folder !== "INBOX" && !(await client.list()).some((f) => f.path === folder)) await client.mailboxCreate(folder);
    const uids: number[] = [];
    for (const m of mails) {
      const res = await client.append(folder, Buffer.from(m.raw), m.flags ?? [], m.date);
      if (!res || !res.uid) throw new Error("server did not report the appended UID (UIDPLUS)");
      uids.push(res.uid);
    }
    return uids;
  } finally {
    await client.logout();
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => (typeof addr === "object" && addr ? resolve(addr.port) : reject(new Error("no port"))));
    });
  });
}

async function waitForPort(port: number, proc: ChildProcess): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`dovecot exited with code ${proc.exitCode}`);
    const ok = await new Promise<boolean>((resolve) => {
      const socket = connect(port, "127.0.0.1");
      socket.once("connect", () => (socket.destroy(), resolve(true)));
      socket.once("error", () => resolve(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("dovecot did not start listening in time");
}
