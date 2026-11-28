/**
 * Low-level HTTP access to the RAGFlow v1 API.
 *
 * Every endpoint answers with the envelope `{code, message, data}`; `code` 0
 * means success, anything else is an application error even when the HTTP
 * status is 200. This module turns that into "return `data` or throw
 * {@link RagflowError}", so the higher-level client never has to look at
 * envelopes or status codes.
 */

/** An error reported by RAGFlow (or a transport failure talking to it). */
export class RagflowError extends Error {
  override name = "RagflowError";
  constructor(
    message: string,
    /** "METHOD /path" of the failed request. */
    readonly endpoint: string,
    /** HTTP status, if a response arrived. */
    readonly status?: number,
    /** RAGFlow's application error code, if the envelope carried one. */
    readonly code?: number,
  ) {
    super(`${endpoint}: ${message}`);
  }
}

/**
 * Whether RAGFlow refused to change a document because it is queued or being
 * parsed ("document is currently "SCHEDULED" and cannot be modified"). That
 * is temporary: the same request succeeds once parsing has finished.
 */
export function isDocumentBusy(err: unknown): boolean {
  return err instanceof RagflowError && /is currently "\w+" and cannot be modified/.test(err.message);
}

/** Query string values; arrays become repeated parameters. */
export type Query = Record<string, string | number | boolean | string[] | undefined>;

export type RequestBody =
  | { json: unknown }
  | { form: FormData };

export interface HttpOptions {
  /** Server root, e.g. `https://ragflow.example.org` (the `/api/v1` prefix is added here). */
  baseUrl: string;
  apiKey: string;
  /** Per-request timeout in milliseconds. */
  timeoutMs?: number;
  /** Injected for tests; defaults to the global fetch. */
  fetch?: typeof fetch;
}

export class RagflowHttp {
  private readonly apiRoot: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: HttpOptions) {
    this.apiRoot = options.baseUrl.replace(/\/+$/, "") + "/api/v1";
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.fetchFn = options.fetch ?? fetch;
  }

  /**
   * Send one request and return the envelope's `data`.
   *
   * Throws {@link RagflowError} for transport failures, non-JSON answers, and
   * envelopes with a non-zero `code`. The API key is sent as a bearer token and
   * never appears in error messages.
   */
  async request(method: string, path: string, query?: Query, body?: RequestBody): Promise<unknown> {
    const endpoint = `${method} ${path}`;
    const url = new URL(this.apiRoot + path);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (Array.isArray(v)) for (const item of v) url.searchParams.append(k, item);
      else if (v !== undefined) url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = { Authorization: `Bearer ${this.apiKey}` };
    let payload: string | FormData | undefined;
    if (body && "json" in body) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body.json);
    } else if (body) {
      // fetch sets the multipart Content-Type (with boundary) itself.
      payload = body.form;
    }

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method,
        headers,
        body: payload ?? null,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new RagflowError(`request failed: ${(err as Error).message}`, endpoint);
    }

    return this.unwrap(endpoint, response, await response.text());
  }

  /**
   * Send a GET that answers with a file (document downloads) and return its
   * bytes. Errors still come as JSON envelopes, and are thrown like in {@link request}.
   */
  async download(path: string): Promise<Uint8Array> {
    const endpoint = `GET ${path}`;
    let response: Response;
    try {
      response = await this.fetchFn(new URL(this.apiRoot + path), {
        headers: { Authorization: `Bearer ${this.apiKey}` },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new RagflowError(`request failed: ${(err as Error).message}`, endpoint);
    }
    // A successful download is application/octet-stream, even for .json files.
    if ((response.headers.get("content-type") ?? "").startsWith("application/json")) {
      this.unwrap(endpoint, response, await response.text());
      throw new RagflowError("expected a file, got a JSON answer", endpoint, response.status);
    }
    if (!response.ok) throw new RagflowError(`HTTP ${response.status}`, endpoint, response.status);
    return new Uint8Array(await response.arrayBuffer());
  }

  /** The envelope's `data`, or a {@link RagflowError}. */
  private unwrap(endpoint: string, response: Response, text: string): unknown {
    let envelope: unknown;
    try {
      envelope = JSON.parse(text);
    } catch {
      throw new RagflowError(
        `expected JSON, got HTTP ${response.status}: ${text.slice(0, 200)}`,
        endpoint,
        response.status,
      );
    }
    if (!isEnvelope(envelope)) {
      throw new RagflowError(`unexpected response shape (HTTP ${response.status})`, endpoint, response.status);
    }
    if (envelope.code !== 0) {
      throw new RagflowError(String(envelope.message ?? "unknown error"), endpoint, response.status, envelope.code);
    }
    return envelope.data;
  }
}

interface Envelope {
  code: number;
  message?: unknown;
  data?: unknown;
}

function isEnvelope(value: unknown): value is Envelope {
  return typeof value === "object" && value !== null && typeof (value as Envelope).code === "number";
}
