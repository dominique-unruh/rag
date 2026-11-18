/**
 * XOAUTH2 IMAP login end to end: a fake identity provider issues the tokens,
 * and the local Dovecot checks them with the provider (token introspection).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AccountConfig, loadMailConfig, oauthClient, oauthTokenKey, THUNDERBIRD_CLIENT_ID } from "../../src/mail/config.ts";
import { ImapSession } from "../../src/mail/imap.ts";
import { OAuthSession } from "../../src/shared/oauth.ts";
import { type KeyringBackend, Secrets } from "../../src/shared/secrets.ts";
import { FakeOAuthProvider } from "../helpers/fake-oauth-provider.ts";
import { type Dovecot, startDovecot } from "../imap-server/dovecot.ts";

let provider: FakeOAuthProvider;
let server: Dovecot;
let account: AccountConfig;

beforeAll(async () => {
  provider = new FakeOAuthProvider();
  await provider.start();
  server = await startDovecot([{ user: "alice", password: "unused" }], { oauth2IntrospectionUrl: `${provider.base}/introspect` });
  account = { host: server.host, port: server.port, security: "none", username: "alice", auth: "xoauth2", exclude_folders: [] };
}, 30_000);

afterAll(async () => {
  await server?.stop();
  await provider?.stop();
});

function keyring(): KeyringBackend {
  const store = new Map<string, string>();
  return { get: (s, k) => store.get(`${s}/${k}`) ?? null, set: (s, k, v) => void store.set(`${s}/${k}`, v) };
}

describe("XOAUTH2 login", () => {
  it("signs in through the browser once, then logs in to IMAP with the access token", async () => {
    const login = new OAuthSession(
      { endpoints: { authorizeUrl: `${provider.base}/authorize`, tokenUrl: `${provider.base}/token` }, clientId: "c", scopes: ["imap", "offline_access"] },
      {
        secrets: new Secrets({ keyring: keyring(), interactive: true }),
        tokenKey: oauthTokenKey(account),
        label: "alice",
        openBrowser: (url) => void fetch(url).catch(() => undefined),
        notify: () => undefined,
      },
    );
    const session = await ImapSession.connect(account, { accessToken: await login.accessToken() });
    expect((await session.listFolders()).map((f) => f.path)).toContain("INBOX");
    await session.close();
  });

  it("is refused with a token the provider does not know", async () => {
    await expect(ImapSession.connect(account, { accessToken: "forged" })).rejects.toThrow(/authentication failed/i);
  });
});

describe("OAuth2 account config", () => {
  const config = (account: object) => ({ path: "/x/config.yaml", data: { mail: { accounts: { ut: account }, datasets: {} } } });

  it("defaults to Thunderbird's client id, the common tenant and Microsoft's IMAP scope", () => {
    const ut = loadMailConfig(config({ host: "outlook.office365.com", username: "a@ut.ee", auth: "xoauth2" })).accounts["ut"]!;
    const client = oauthClient(ut);
    expect(client.clientId).toBe(THUNDERBIRD_CLIENT_ID);
    expect(client.endpoints.tokenUrl).toBe("https://login.microsoftonline.com/common/oauth2/v2.0/token");
    expect(client.scopes).toEqual(["https://outlook.office.com/IMAP.AccessAsUser.All", "offline_access"]);
    expect(client.authorizeParams).toEqual({ login_hint: "a@ut.ee" });
    expect(oauthTokenKey(ut)).toBe("oauth:outlook.office365.com:a@ut.ee");
  });

  it("takes client id and tenant from the config", () => {
    const ut = loadMailConfig(
      config({ host: "outlook.office365.com", username: "a@ut.ee", auth: "xoauth2", oauth: { client_id: "mine", tenant: "ut.ee" } }),
    ).accounts["ut"]!;
    expect(oauthClient(ut)).toMatchObject({ clientId: "mine", endpoints: { authorizeUrl: "https://login.microsoftonline.com/ut.ee/oauth2/v2.0/authorize" } });
  });

  it("rejects settings that do not fit the auth method", () => {
    expect(() => loadMailConfig(config({ host: "h", username: "u", auth: "xoauth2", password: { keyring: "k" } }))).toThrow(/not used with auth: xoauth2/);
    expect(() => loadMailConfig(config({ host: "h", username: "u", oauth: { tenant: "t" } }))).toThrow(/only used with auth: xoauth2/);
  });
});
