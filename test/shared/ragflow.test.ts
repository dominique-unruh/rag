import { describe, expect, it } from "vitest";
import { Ragflow, RagflowError } from "../../src/shared/ragflow/index.ts";

interface Recorded {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: unknown;
}

/**
 * Fake fetch: records each request and answers from `responses` in order.
 * A response is the envelope object (sent as JSON with HTTP 200) or a Response.
 */
function fakeFetch(responses: (object | Response)[]): { fetch: typeof fetch; requests: Recorded[] } {
  const requests: Recorded[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({
      method: init?.method ?? "GET",
      url: new URL(String(input)),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body,
    });
    const next = responses.shift();
    if (next === undefined) throw new Error("unexpected request");
    return next instanceof Response ? next : new Response(JSON.stringify(next), { status: 200 });
  }) as typeof fetch;
  return { fetch: fetchFn, requests };
}

const ok = (data: unknown) => ({ code: 0, message: "success", data });

function client(responses: (object | Response)[]) {
  const fake = fakeFetch(responses);
  return { ragflow: new Ragflow({ baseUrl: "https://rf.example.org/", apiKey: "SECRET", fetch: fake.fetch }), ...fake };
}

describe("Ragflow client", () => {
  it("sends the bearer key to /api/v1 and unwraps the envelope", async () => {
    const { ragflow, requests } = client([ok([{ id: "d1", name: "Mail", document_count: 3 }])]);
    expect(await ragflow.listDatasets()).toEqual([
      { id: "d1", name: "Mail", documentCount: 3, chunkCount: 0, chunkMethod: undefined },
    ]);
    expect(requests[0]?.url.pathname).toBe("/api/v1/datasets");
    expect(requests[0]?.headers["Authorization"]).toBe("Bearer SECRET");
  });

  it("turns a non-zero envelope code into RagflowError without the key", async () => {
    const { ragflow } = client([{ code: 102, message: "parse_type is required" }]);
    const err = await ragflow.createDataset({ name: "x" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RagflowError);
    expect((err as RagflowError).code).toBe(102);
    expect((err as Error).message).toBe("POST /datasets: parse_type is required");
    expect((err as Error).message).not.toContain("SECRET");
  });

  it("reports non-JSON answers with the HTTP status", async () => {
    const { ragflow } = client([new Response("<html>Bad Gateway</html>", { status: 502 })]);
    await expect(ragflow.listDatasets()).rejects.toThrow(/HTTP 502/);
  });

  it("creates datasets with the v1.0.0 required fields", async () => {
    const { ragflow, requests } = client([ok({ id: "n", name: "New" })]);
    await ragflow.createDataset({ name: "New" });
    expect(JSON.parse(String(requests[0]?.body))).toEqual({ name: "New", parse_type: 1, parser_id: "naive" });
  });

  it("refuses an ambiguous dataset name", async () => {
    const { ragflow } = client([ok([{ id: "a", name: "Mail" }, { id: "b", name: "Mail" }])]);
    await expect(ragflow.findDataset("Mail")).rejects.toThrow(/more than one/);
  });

  it("pages through documents and encodes filters", async () => {
    const doc = (id: string) => ({ id, name: `${id}.md`, meta_fields: { message_id: `<${id}>` } });
    const { ragflow, requests } = client([
      ok({ docs: [doc("a"), doc("b")], total: 3 }),
      ok({ docs: [doc("c")], total: 3 }),
    ]);
    const docs = await ragflow.dataset("ds").listDocuments({
      pageSize: 2,
      metadata: { message_id: ["<a>", "<c>"] },
      status: ["UNSTART", "FAILED"],
    });
    expect(docs.map((d) => d.id)).toEqual(["a", "b", "c"]);
    expect(docs[0]?.metaFields).toEqual({ message_id: "<a>" });
    const q = requests[0]?.url.searchParams;
    expect(q?.get("metadata")).toBe('{"message_id":["<a>","<c>"]}');
    expect(q?.getAll("run")).toEqual(["UNSTART", "FAILED"]);
    expect(requests[1]?.url.searchParams.get("page")).toBe("2");
  });

  it("uploads files as multipart form data", async () => {
    const { ragflow, requests } = client([ok([{ id: "x", name: "m.md" }])]);
    const docs = await ragflow.dataset("ds").upload([{ name: "m.md", data: new TextEncoder().encode("# hi") }]);
    expect(docs[0]?.status).toBe("UNSTART");
    const form = requests[0]?.body as FormData;
    const file = form.get("file") as File;
    expect(file.name).toBe("m.md");
    expect(await file.text()).toBe("# hi");
  });

  it("neutralises remote images in Markdown/HTML uploads, leaves other files alone", async () => {
    const { ragflow, requests } = client([ok([{ id: "a", name: "m.md" }, { id: "b", name: "x.txt" }])]);
    const md = "Hi ![pixel](https://t.example.org/p.gif)";
    await ragflow.dataset("ds").upload([
      { name: "m.md", data: new TextEncoder().encode(md) },
      { name: "x.txt", data: new TextEncoder().encode(md) },
    ]);
    const files = (requests[0]?.body as FormData).getAll("file") as File[];
    expect(await files[0]?.text()).toBe("Hi (image: pixel)");
    expect(await files[1]?.text()).toBe(md);
  });

  it("replaces metadata with PATCH meta_fields", async () => {
    const { ragflow, requests } = client([ok({})]);
    await ragflow.dataset("ds").setMetadata("doc", { kind: "mail", to: ["a@x", "b@x"] });
    expect(requests[0]?.method).toBe("PATCH");
    expect(requests[0]?.url.pathname).toBe("/api/v1/datasets/ds/documents/doc");
    expect(JSON.parse(String(requests[0]?.body))).toEqual({ meta_fields: { kind: "mail", to: ["a@x", "b@x"] } });
  });
});

describe("reading single documents", () => {
  const json = (body: object) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

  it("gets a document by id, and undefined for an id the dataset does not have", async () => {
    const { ragflow, requests } = client([
      ok({ docs: [{ id: "doc", name: "a.md", meta_fields: { kind: "mail" } }], total: 1 }),
      { code: 102, message: "you don't own the document nope" },
    ]);
    const ds = ragflow.dataset("ds");
    expect(await ds.getDocument("doc")).toMatchObject({ id: "doc", name: "a.md", metaFields: { kind: "mail" } });
    expect(requests[0]?.url.searchParams.get("id")).toBe("doc");
    expect(await ds.getDocument("nope")).toBeUndefined();
  });

  it("downloads the stored file, and reports error envelopes", async () => {
    const { ragflow, requests } = client([
      new Response("# Hi\n", { status: 200, headers: { "content-type": "application/octet-stream" } }),
      json({ code: 404, message: "Resource not found" }),
    ]);
    const ds = ragflow.dataset("ds");
    expect(new TextDecoder().decode(await ds.download("doc"))).toBe("# Hi\n");
    expect(requests[0]?.url.pathname).toBe("/api/v1/datasets/ds/documents/doc");
    await expect(ds.download("gone")).rejects.toThrow("GET /datasets/ds/documents/gone: Resource not found");
  });

  it("pages through a document's chunks", async () => {
    const { ragflow, requests } = client([
      ok({ chunks: [{ id: "c1", content: "one" }, { id: "c2", content: "two" }], total: 3 }),
      ok({ chunks: [{ id: "c3", content: "three" }], total: 3 }),
    ]);
    const got = [];
    for await (const c of ragflow.dataset("ds").chunks("doc", 2)) got.push(c.content);
    expect(got).toEqual(["one", "two", "three"]);
    expect(requests.map((r) => r.url.searchParams.get("page"))).toEqual(["1", "2"]);
  });
});
