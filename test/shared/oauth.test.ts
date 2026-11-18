import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OAuthError, OAuthSession, type OAuthOptions } from "../../src/shared/oauth.ts";
import { type KeyringBackend, type Prompter, Secrets } from "../../src/shared/secrets.ts";
import { StopController } from "../../src/shared/stop.ts";
import { FakeOAuthProvider } from "../helpers/fake-oauth-provider.ts";


function memoryKeyring(initial: Record<string, string> = {}): KeyringBackend & { store: Map<string, string> } {
  const store = new Map(Object.entries(initial).map(([k, v]) => [`rag/${k}`, v]));
  return { store, get: (s, k) => store.get(`${s}/${k}`) ?? null, set: (s, k, v) => void store.set(`${s}/${k}`, v) };
}

const noPrompts: Prompter = {
  askSecret: async (q) => {
    throw new Error(`unexpected prompt ${q}`);
  },
  confirm: async (q) => {
    throw new Error(`unexpected confirm ${q}`);
  },
};

let provider: FakeOAuthProvider;
beforeEach(async () => {
  provider = new FakeOAuthProvider();
  await provider.start();
});
afterEach(() => provider.stop());

function session(opts: { keyring: KeyringBackend; interactive: boolean; reauth?: boolean; prompter?: Prompter } & Partial<OAuthOptions>) {
  const opened: string[] = [];
  const messages: string[] = [];
  const secrets = new Secrets({ keyring: opts.keyring, interactive: opts.interactive, reauth: opts.reauth ?? false, prompter: opts.prompter ?? noPrompts });
  const s = new OAuthSession(
    {
      endpoints: { authorizeUrl: `${provider.base}/authorize`, tokenUrl: `${provider.base}/token` },
      clientId: "client-1",
      scopes: ["imap", "offline_access"],
      authorizeParams: { login_hint: "alice@ut.example" },
    },
    {
      secrets,
      tokenKey: "oauth:imap.example:alice",
      label: "alice (ut)",
      // The "browser": follows the provider's redirect to our loopback listener.
      openBrowser: (url) => {
        opened.push(url);
        void fetch(url).catch(() => undefined);
      },
      notify: (m) => void messages.push(m),
      ...(opts.stop ? { stop: opts.stop } : {}),
      ...(opts.loginTimeoutMs ? { loginTimeoutMs: opts.loginTimeoutMs } : {}),
    },
  );
  return { s, opened, messages };
}

describe("OAuthSession", () => {
  it("signs in through the browser with PKCE and stores the refresh token", async () => {
    const keyring = memoryKeyring();
    const { s, opened } = session({ keyring, interactive: true });
    expect(await s.accessToken()).toBe("access-2");
    expect(opened).toHaveLength(1);
    const q = provider.authorizeQueries[0]!;
    expect(q.get("client_id")).toBe("client-1");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("login_hint")).toBe("alice@ut.example");
    expect(q.get("scope")).toBe("imap offline_access");
    expect(q.get("redirect_uri")).toMatch(/^http:\/\/localhost:\d+$/);
    expect(keyring.store.get("rag/oauth:imap.example:alice")).toBe("refresh-2");
  });

  it("refreshes silently with the stored token and stores the rotated one", async () => {
    provider.validRefresh.add("stored");
    const keyring = memoryKeyring({ "oauth:imap.example:alice": "stored" });
    const { s, opened } = session({ keyring, interactive: false });
    expect(await s.accessToken()).toBe("access-1");
    expect(opened).toEqual([]);
    expect(keyring.store.get("rag/oauth:imap.example:alice")).toBe("refresh-1");
  });

  it("reuses a valid access token, and shares one refresh between concurrent callers", async () => {
    provider.validRefresh.add("stored");
    const { s } = session({ keyring: memoryKeyring({ "oauth:imap.example:alice": "stored" }), interactive: false });
    const tokens = await Promise.all([s.accessToken(), s.accessToken(), s.accessToken()]);
    expect(new Set(tokens).size).toBe(1);
    await s.accessToken();
    expect(provider.tokenRequests).toHaveLength(1);
  });

  it("refreshes again when the access token is about to expire", async () => {
    provider.validRefresh.add("stored");
    provider.expiresIn = 60; // below the safety margin
    const { s } = session({ keyring: memoryKeyring({ "oauth:imap.example:alice": "stored" }), interactive: false });
    expect(await s.accessToken()).toBe("access-1");
    expect(await s.accessToken()).toBe("access-2"); // used the rotated refresh token
  });

  it("without a terminal, a missing or revoked login is an error pointing to `mail login`", async () => {
    const { s } = session({ keyring: memoryKeyring({ "oauth:imap.example:alice": "revoked" }), interactive: false });
    const err = await s.accessToken().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OAuthError);
    expect((err as Error).message).toMatch(/mail login/);
    expect((err as Error).message).not.toMatch(/revoked/);
  });

  it("on a terminal, a revoked login falls back to the browser sign-in", async () => {
    const keyring = memoryKeyring({ "oauth:imap.example:alice": "revoked" });
    const { s, messages } = session({ keyring, interactive: true });
    expect(await s.accessToken()).toBe("access-2");
    expect(messages.join("\n")).toMatch(/no longer valid/);
    expect(keyring.store.get("rag/oauth:imap.example:alice")).toBe("refresh-2");
  });

  it("with --reauth, asks whether to keep the stored login", async () => {
    provider.validRefresh.add("stored");
    const asked: string[] = [];
    const prompter: Prompter = { ...noPrompts, confirm: async (q) => (asked.push(q), false) };
    const { s, opened } = session({ keyring: memoryKeyring({ "oauth:imap.example:alice": "stored" }), interactive: true, reauth: true, prompter });
    expect(await s.accessToken()).toBe("access-2");
    expect(asked).toEqual(["Use stored OAuth2 login for alice (ut)?"]);
    expect(opened).toHaveLength(1);
  });

  it("reports a declined sign-in with the provider's message, first line only", async () => {
    provider.signIn = "deny";
    const { s } = session({ keyring: memoryKeyring(), interactive: true });
    await expect(s.accessToken()).rejects.toThrow(/^browser sign-in failed: access_denied: AADSTS65004: User declined\.$/);
  });

  it("ignores callbacks with a wrong state", async () => {
    provider.signIn = "hang";
    const stop = new StopController();
    const { s, opened } = session({ keyring: memoryKeyring(), interactive: true, stop });
    const pending = s.accessToken();
    await waitFor(() => opened.length === 1);
    const port = new URL(new URL(opened[0]!).searchParams.get("redirect_uri")!).port;
    const forged = await fetch(`http://127.0.0.1:${port}/?code=evil&state=wrong`);
    expect(forged.status).toBe(404);
    stop.request();
    await expect(pending).rejects.toThrow(/aborted/);
    expect(provider.tokenRequests).toEqual([]);
  });

  it("gives up after the sign-in timeout", async () => {
    provider.signIn = "hang";
    const { s } = session({ keyring: memoryKeyring(), interactive: true, loginTimeoutMs: 200 });
    await expect(s.accessToken()).rejects.toThrow(/timed out/);
  });

  it("login() replaces a working stored login", async () => {
    provider.validRefresh.add("stored");
    const keyring = memoryKeyring({ "oauth:imap.example:alice": "stored" });
    const { s, opened } = session({ keyring, interactive: true });
    await s.login();
    expect(opened).toHaveLength(1);
    expect(keyring.store.get("rag/oauth:imap.example:alice")).toBe("refresh-2");
    expect(await s.accessToken()).toBe("access-2");
  });
});

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !condition(); i++) await new Promise((r) => setTimeout(r, 10));
  if (!condition()) throw new Error("condition not met");
}
