import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A fake identity provider: `/authorize` plays the sign-in page (redirects
 * straight back with a code, or with an error), `/token` checks PKCE and
 * issues tokens, rotating the refresh token on every refresh.
 */
export class FakeOAuthProvider {
  server!: Server;
  base = "";
  /** What the next sign-in does: issue a code, deny, or do nothing (user never finishes). */
  signIn: "approve" | "deny" | "hang" = "approve";
  expiresIn = 3600;
  validRefresh = new Set<string>();
  authorizeQueries: URLSearchParams[] = [];
  tokenRequests: URLSearchParams[] = [];
  /** The user every issued access token belongs to (reported by `/introspect`). */
  user = "alice";
  /** Issued access tokens and their user; tests may revoke by deleting. */
  accessTokens = new Map<string, string>();
  private codes = new Map<string, { challenge: string; redirect: string }>();
  private counter = 0;

  async start() {
    this.server = createServer((req, res) => {
      const url = new URL(req.url!, "http://x");
      if (url.pathname === "/authorize") {
        const q = url.searchParams;
        this.authorizeQueries.push(q);
        if (this.signIn === "hang") return void res.writeHead(200).end("sign in…");
        const back = new URL(q.get("redirect_uri")!);
        back.searchParams.set("state", q.get("state")!);
        if (this.signIn === "deny") {
          back.searchParams.set("error", "access_denied");
          back.searchParams.set("error_description", "AADSTS65004: User declined.\r\nTrace ID: 123");
        } else {
          const code = `code-${++this.counter}`;
          this.codes.set(code, { challenge: q.get("code_challenge")!, redirect: q.get("redirect_uri")! });
          back.searchParams.set("code", code);
        }
        return void res.writeHead(302, { Location: back.href }).end();
      }
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const f = new URLSearchParams(body);
        const send = (status: number, json: object) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(json));
        if (url.pathname === "/introspect") {
          // For the IMAP server (RFC 7662): is this access token valid, and whose is it?
          const user = this.accessTokens.get(f.get("token") ?? "");
          return send(200, user ? { active: true, username: user } : { active: false });
        }
        this.tokenRequests.push(f);
        if (f.get("grant_type") === "authorization_code") {
          const issued = this.codes.get(f.get("code")!);
          const verifierHash = createHash("sha256").update(f.get("code_verifier")!).digest("base64url");
          if (!issued || issued.challenge !== verifierHash || issued.redirect !== f.get("redirect_uri")) return send(400, { error: "invalid_grant" });
          this.codes.delete(f.get("code")!);
          return send(200, this.issue());
        }
        if (f.get("grant_type") === "refresh_token") {
          const old = f.get("refresh_token")!;
          if (!this.validRefresh.delete(old)) return send(400, { error: "invalid_grant", error_description: "AADSTS70008: expired" });
          return send(200, this.issue());
        }
        send(400, { error: "unsupported_grant_type" });
      });
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  private issue() {
    const n = ++this.counter;
    this.validRefresh.add(`refresh-${n}`);
    this.accessTokens.set(`access-${n}`, this.user);
    return { access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: this.expiresIn, token_type: "Bearer" };
  }

  stop() {
    return new Promise<void>((r) => this.server.close(() => r()));
  }
}
