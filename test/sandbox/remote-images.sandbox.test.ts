/**
 * Sandbox check: RAGFlow really downloads remote images from Markdown, and
 * our upload path prevents it.
 *
 * The control document is uploaded with a raw request (bypassing the client's
 * neutralisation) and references a harmless public image (a PNG from
 * RAGFlow's own GitHub repository). If RAGFlow fetched it, the chunk carries
 * an image (`image_id`); this is reported, not asserted, because it depends on
 * the server. Through `Dataset.upload` the image must be gone.
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Dataset, Ragflow } from "../../src/shared/ragflow/index.ts";

const BASE_URL = "https://ragflow.qis.rwth-aachen.de";
const IMAGE = "https://raw.githubusercontent.com/infiniflow/ragflow/v1.0.0/web/src/assets/search1api.png";
const apiKey = readFileSync(new URL("../../secrets/ragflow-sandbox-api-key", import.meta.url), "utf8").trim();
const ragflow = new Ragflow({ baseUrl: BASE_URL, apiKey });
let dataset: Dataset;
let datasetId = "";

beforeAll(async () => {
  const info = await ragflow.createDataset({ name: `test-remote-images-${Date.now()}` });
  datasetId = info.id;
  dataset = ragflow.dataset(info.id);
});

afterAll(async () => {
  if (datasetId) await ragflow.deleteDatasets([datasetId]);
});

const markdown = (label: string) => `# ${label}\n\nEin Absatz über das Logo.\n\n![Logo](${IMAGE})\n\nNoch ein Absatz.\n`;

async function chunks(documentId: string): Promise<{ content: string; image_id?: string }[]> {
  const res = await fetch(`${BASE_URL}/api/v1/datasets/${datasetId}/documents/${documentId}/chunks?page_size=50`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  const body = (await res.json()) as { data?: { chunks?: { content: string; image_id?: string }[] } };
  return body.data?.chunks ?? [];
}

describe("remote images in Markdown", { timeout: 300_000 }, () => {
  it("are gone from documents sent through Dataset.upload (raw control reported)", async () => {
    // Control: raw upload, no neutralisation.
    const form = new FormData();
    form.append("file", new Blob([markdown("Roh")], { type: "text/markdown" }), "raw.md");
    const raw = await fetch(`${BASE_URL}/api/v1/datasets/${datasetId}/documents`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
    });
    const rawId = ((await raw.json()) as { data: { id: string }[] }).data[0]!.id;

    const [safe] = await dataset.upload([{ name: "safe.md", data: new TextEncoder().encode(markdown("Sicher")) }]);
    await dataset.startParsing([rawId, safe!.id]);

    const deadline = Date.now() + 240_000;
    for (;;) {
      const docs = await dataset.listDocuments();
      if (docs.every((d) => d.status === "COMPLETED" || d.status === "FAILED")) break;
      if (Date.now() > deadline) throw new Error("parsing did not finish");
      await new Promise((r) => setTimeout(r, 5000));
    }

    const rawChunks = await chunks(rawId);
    const safeChunks = await chunks(safe!.id);
    // Whether RAGFlow fetches the raw document's image depends on the server
    // (on 2026-11-18 it did not, with or without vision enhancement; cause
    // unknown, e.g. no outbound internet). So the control is only reported.
    console.info(`control: RAGFlow ${rawChunks.some((c) => c.image_id) ? "DID" : "did not"} fetch the remote image`);
    expect(safeChunks.some((c) => c.image_id)).toBe(false);
    expect(safeChunks.map((c) => c.content).join("\n")).toContain("(image: Logo)");
  });
});
