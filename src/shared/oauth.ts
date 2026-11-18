/**
 * OAuth2 for command-line clients (public clients, no client secret needed).
 *
 * Token model:
 *   - The **refresh token** is long-lived and stored in the keyring (via
 *     {@link Secrets}). Providers rotate it on most refreshes, so every new one
 *     is written back at once; losing that write would strand the login.
 *   - The **access token** is short-lived (~1 h) and kept only in memory. It is
 *     reused while it is valid for at least {@link EXPIRY_MARGIN_MS}.
 *
 * The first login (or one after the refresh token was revoked) is interactive:
 * the authorization-code flow with PKCE and a loopback redirect (RFC 8252). We
 * listen on `http://localhost:<random port>`, open the system browser at the
 * provider's sign-in page, and receive the code when the browser is redirected
 * back. The URL is always printed too, in case no browser opens. Device-code
 * login is deliberately not offered (many tenants block it; PLAN.md §5).
 *
 * Tokens are never logged or included in error messages.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Secrets } from "./secrets.ts";
import type { StopSignal } from "./stop.ts";

/** Where a provider's sign-in page and token endpoint are. */
export interface OAuthEndpoints {
  authorizeUrl: string;
  tokenUrl: string;
}

/** Microsoft identity platform (v2.0); `tenant` is "common", "organizations", a domain or a tenant id. */
export function microsoftEndpoints(tenant = "common"): OAuthEndpoints {
  const base = `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0`;
  return { authorizeUrl: `${base}/authorize`, tokenUrl: `${base}/token` };
}

export interface OAuthClientConfig {
  endpoints: OAuthEndpoints;
  clientId: string;
  /** Must include whatever makes the provider issue a refresh token (Microsoft: `offline_access`). */
  scopes: string[];
  /** Extra sign-in page parameters, e.g. `{ login_hint: "alice@example.org" }`. */
  authorizeParams?: Record<string, string>;
}

export interface OAuthOptions {
  secrets: Secrets;
  /** Keyring key of the refresh token (service as configured in `secrets`). */
  tokenKey: string;
  /** Human description for messages, e.g. "UT mail (alice@ut.ee)". */
  label: string;
  /** Opens a URL in the user's browser; default: the platform's opener, errors ignored. */
  openBrowser?: (url: string) => void;
  /** Where instructions for the user go; default: stderr. */
  notify?: (message: string) => void;
  /** Aborts a pending interactive login (e.g. Ctrl-C). */
  stop?: StopSignal;
  /** How long to wait for the browser sign-in; default 5 minutes. */
  loginTimeoutMs?: number;
}

/** A login problem; the message names the login, never a token. */
export class OAuthError extends Error {
  override name = "OAuthError";
}

/** Access tokens closer than this to expiry are refreshed before use. */
export const EXPIRY_MARGIN_MS = 5 * 60 * 1000;

const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

/**
 * The OAuth2 login of one account. Concurrent callers share one refresh or
 * login (a sync opens several IMAP connections at once).
 */
export class OAuthSession {
  private cached: { token: string; expiresAt: number } | undefined;
  private pending: Promise<string> | undefined;

  constructor(
    private readonly client: OAuthClientConfig,
    private readonly options: OAuthOptions,
  ) {}

  /**
   * A valid access token: the cached one, else a refresh with the stored
   * refresh token, else (terminal only) an interactive login.
   */
  accessToken(): Promise<string> {
    if (this.cached && this.cached.expiresAt - Date.now() > EXPIRY_MARGIN_MS) return Promise.resolve(this.cached.token);
    this.pending ??= this.obtain().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  /** Run the interactive login now, replacing any stored login. */
  async login(): Promise<void> {
    if (!this.options.secrets.canPrompt) throw new OAuthError(`cannot sign in for ${this.options.label}: not running in a terminal`);
    await this.remember(await this.interactiveLogin());
  }

  private async obtain(): Promise<string> {
    const { secrets, tokenKey, label } = this.options;
    const stored = await secrets.lookup(tokenKey);
    if (stored && (await secrets.keepStored(`OAuth2 login for ${label}`))) {
      const refreshed = await this.refresh(stored);
      if (refreshed) return this.remember(refreshed);
      this.notify(`The stored login for ${label} is no longer valid.`);
    }
    if (!secrets.canPrompt) {
      throw new OAuthError(
        `${label} needs an interactive OAuth2 sign-in, but stdin is not a terminal. Run \`mail login\` for this account in a terminal first.`,
      );
    }
    return this.remember(await this.interactiveLogin());
  }

  /** Cache the access token and store the (possibly rotated) refresh token. */
  private async remember(tokens: { access: string; refresh: string | undefined; expiresIn: number }): Promise<string> {
    // Store before using the access token: the old refresh token may already be void.
    if (tokens.refresh) await this.options.secrets.store(this.options.tokenKey, tokens.refresh);
    this.cached = { token: tokens.access, expiresAt: Date.now() + tokens.expiresIn * 1000 };
    return tokens.access;
  }

  /** Exchange the refresh token; undefined if the provider no longer accepts it. */
  private async refresh(refreshToken: string) {
    const result = await this.tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken });
    if (result.access_token) return toTokens(result.access_token, result, refreshToken);
    if (result.error === "invalid_grant") return undefined;
    throw new OAuthError(`refreshing the login for ${this.options.label} failed: ${describeError(result)}`);
  }

  private async interactiveLogin() {
    const { label } = this.options;
    const verifier = base64url(randomBytes(48));
    const challenge = base64url(createHash("sha256").update(verifier).digest());
    const state = base64url(randomBytes(16));
    const listener = await LoopbackListener.start(state);
    try {
      const redirectUri = `http://localhost:${listener.port}`;
      const url = new URL(this.client.endpoints.authorizeUrl);
      const params = {
        client_id: this.client.clientId,
        response_type: "code",
        redirect_uri: redirectUri,
        scope: this.client.scopes.join(" "),
        state,
        code_challenge: challenge,
        code_challenge_method: "S256",
        ...this.client.authorizeParams,
      };
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      this.notify(`Sign in for ${label} in your browser. If it does not open, visit:\n${url.href}`);
      (this.options.openBrowser ?? openInBrowser)(url.href);
      const code = await listener.waitForCode(this.options.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS, this.options.stop);
      const result = await this.tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier });
      if (!result.access_token) throw new OAuthError(`sign-in for ${label} failed: ${describeError(result)}`);
      if (!result.refresh_token) {
        throw new OAuthError(`sign-in for ${label} returned no refresh token (missing scope like "offline_access"?)`);
      }
      this.notify(`Signed in for ${label}.`);
      return toTokens(result.access_token, result, undefined);
    } finally {
      await listener.close();
    }
  }

  private async tokenRequest(fields: Record<string, string>): Promise<TokenResponse> {
    const body = new URLSearchParams({ client_id: this.client.clientId, scope: this.client.scopes.join(" "), ...fields });
    let response: Response;
    try {
      response = await fetch(this.client.endpoints.tokenUrl, { method: "POST", body, signal: AbortSignal.timeout(30_000) });
    } catch (err) {
      throw new OAuthError(`cannot reach the token endpoint for ${this.options.label}: ${(err as Error).message}`);
    }
    const text = await response.text();
    try {
      // OAuth errors come as HTTP 400 with a JSON body.
      return JSON.parse(text) as TokenResponse;
    } catch {
      throw new OAuthError(`token endpoint for ${this.options.label} answered HTTP ${response.status} without JSON`);
    }
  }

  private notify(message: string): void {
    (this.options.notify ?? ((m) => process.stderr.write(`${m}\n`)))(message);
  }
}

function toTokens(access: string, result: TokenResponse, previousRefresh: string | undefined) {
  return {
    access,
    // Not every refresh rotates the token; keep the old one then.
    refresh: result.refresh_token ?? previousRefresh,
    expiresIn: typeof result.expires_in === "number" ? result.expires_in : 3600,
  };
}

function describeError(r: TokenResponse): string {
  // Microsoft's descriptions carry trace ids over several lines; the first line is the message.
  const description = r.error_description?.split(/\r?\n/)[0];
  return [r.error ?? "unexpected answer", description].filter(Boolean).join(": ");
}

function base64url(bytes: Buffer): string {
  return bytes.toString("base64url");
}

/**
 * The redirect target of the browser sign-in: a short-lived HTTP server on the
 * loopback interface (IPv4 and, if available, IPv6 on the same port, since
 * browsers may resolve "localhost" to either).
 */
class LoopbackListener {
  private settle: ((result: { code: string } | { error: string }) => void) | undefined;
  private readonly result: Promise<{ code: string } | { error: string }>;

  private constructor(
    private readonly servers: Server[],
    readonly port: number,
  ) {
    this.result = new Promise((resolve) => (this.settle = resolve));
  }

  static async start(state: string): Promise<LoopbackListener> {
    // The handler is needed before the listener exists (the port comes first).
    const ref: { listener?: LoopbackListener } = {};
    const handler = (req: IncomingMessage, res: ServerResponse) => ref.listener?.handle(req, res, state);
    const v4 = createServer(handler);
    await new Promise<void>((resolve, reject) => v4.once("error", reject).listen(0, "127.0.0.1", resolve));
    const port = (v4.address() as AddressInfo).port;
    const servers = [v4];
    const v6 = createServer(handler);
    await new Promise<void>((resolve) =>
      v6
        .once("error", () => resolve()) // no IPv6 loopback, or port taken there: IPv4 suffices
        .listen(port, "::1", () => {
          servers.push(v6);
          resolve();
        }),
    );
    ref.listener = new LoopbackListener(servers, port);
    return ref.listener;
  }

  private handle(req: IncomingMessage, res: ServerResponse, state: string): void {
    const params = new URL(req.url ?? "/", "http://localhost").searchParams;
    const code = params.get("code");
    const error = params.get("error");
    // Ignore anything that is not our redirect (favicon, stray or forged requests).
    if ((!code && !error) || params.get("state") !== state) {
      res.writeHead(404).end();
      return;
    }
    const ok = Boolean(code);
    res.writeHead(ok ? 200 : 400, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
    res.end(
      `<!doctype html><title>Sign-in</title><p>${ok ? "Sign-in complete. You can close this tab." : "Sign-in failed; see the terminal."}</p>`,
    );
    this.settle?.(code ? { code } : { error: [error, params.get("error_description")?.split(/\r?\n/)[0]].filter(Boolean).join(": ") });
  }

  async waitForCode(timeoutMs: number, stop: StopSignal | undefined): Promise<string> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new OAuthError("browser sign-in timed out")), timeoutMs);
    });
    const stopped = stop
      ? stop.whenRequested.then(() => {
          throw new OAuthError("browser sign-in aborted");
        })
      : new Promise<never>(() => undefined);
    try {
      const result = await Promise.race([this.result, timeout, stopped]);
      if ("error" in result) throw new OAuthError(`browser sign-in failed: ${result.error}`);
      return result.code;
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    await Promise.all(this.servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()).closeAllConnections())));
  }
}

/** Open a URL with the platform's default handler; failures are ignored (the URL is printed anyway). */
function openInBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
  } catch {
    // No opener available.
  }
}
