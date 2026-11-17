/**
 * Smoke test against the real RAGFlow **sandbox** account (never the user's).
 *
 * Runs only via `npm run test:sandbox`. Creates a throwaway dataset, exercises
 * every client operation the feeders rely on, and deletes the dataset again.
 * The API key is read from secrets/ragflow-sandbox-api-key.
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Dataset, Ragflow } from "../../src/shared/ragflow/index.ts";

const BASE_URL = "https://ragflow.qis.rwth-aachen.de";
const apiKey = readFileSync(new URL("../../secrets/ragflow-sandbox-api-key", import.meta.url), "utf8").trim();
const ragflow = new Ragflow({ baseUrl: BASE_URL, apiKey });

let dataset: Dataset;
let datasetId: string;

beforeAll(async () => {
  const info = await ragflow.createDataset({ name: `test-smoke-${Date.now()}` });
  datasetId = info.id;
  dataset = ragflow.dataset(info.id);
});

afterAll(async () => {
  if (datasetId) await ragflow.deleteDatasets([datasetId]);
});

/** Poll until no document is queued or running any more (parsing is async). */
async function waitForParsing(timeoutMs = 240_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const busy = await dataset.listDocuments({ status: ["CREATED", "SCHEDULED", "RUNNING"] });
    if (busy.length === 0) return;
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error("parsing did not finish in time");
}

describe("RAGFlow sandbox", { timeout: 300_000 }, () => {
  it("finds the new dataset by name", async () => {
    const all = await ragflow.listDatasets();
    const mine = all.find((d) => d.id === datasetId);
    expect(mine).toBeDefined();
    expect(await ragflow.findDataset(mine!.name)).toMatchObject({ id: datasetId });
  });

  it("uploads, sets metadata, looks up by metadata, parses and retrieves", async () => {
    const enc = new TextEncoder();
    const [withMeta, withoutMeta] = await dataset.upload([
      { name: "smoke-a.md", data: enc.encode("# Zebrafink\n\nDer Zebrafink-Workshop findet im Raum 9U10 statt.\n") },
      { name: "smoke-b.md", data: enc.encode("# Orphan\n\nThis document never gets metadata.\n") },
    ]);
    expect(withMeta?.status).toBe("UNSTART");

    await dataset.setMetadata(withMeta!.id, {
      kind: "mail",
      message_id: "<smoke-a@example.org>",
      references: ["<root@example.org>", "<mid@example.org>"],
      date: "2026-11-02",
      datetime: "2026-11-02T09:00:00Z",
    });

    // Exact lookup by Message-ID (the incremental-sync existence check).
    const hit = await dataset.listDocuments({ metadata: { message_id: ["<smoke-a@example.org>", "<other@x>"] } });
    expect(hit.map((d) => d.id)).toEqual([withMeta!.id]);
    expect(hit[0]?.metaFields["references"]).toEqual(["<root@example.org>", "<mid@example.org>"]);

    // Repair-step queries: documents without metadata, documents never parsed.
    const orphans = await dataset.listDocuments({ withoutMetadata: true });
    expect(orphans.map((d) => d.id)).toEqual([withoutMeta!.id]);
    const unstarted = await dataset.listDocuments({ status: ["UNSTART"] });
    expect(unstarted.map((d) => d.id).sort()).toEqual([withMeta!.id, withoutMeta!.id].sort());

    await dataset.deleteDocuments([withoutMeta!.id]);
    await dataset.startParsing([withMeta!.id]);
    await waitForParsing();
    const [parsed] = await dataset.listDocuments();
    expect(parsed?.status).toBe("COMPLETED");
    expect(parsed?.chunkCount).toBeGreaterThan(0);

    const chunks = await ragflow.retrieve({ question: "Zebrafink Workshop Raum", datasetIds: [datasetId] });
    expect(chunks.some((c) => c.content.includes("9U10"))).toBe(true);

    // Retrieval-side metadata filter: list contains, and date range.
    const filtered = await ragflow.retrieve({
      question: "Zebrafink",
      datasetIds: [datasetId],
      metadataCondition: {
        logic: "and",
        conditions: [
          { name: "references", comparison_operator: "contains", value: "<mid@example.org>" },
          { name: "date", comparison_operator: "≥", value: "2026-11-01" },
        ],
      },
    });
    expect(filtered.length).toBeGreaterThan(0);
    const excluded = await ragflow.retrieve({
      question: "Zebrafink",
      datasetIds: [datasetId],
      metadataCondition: { conditions: [{ name: "date", comparison_operator: "≥", value: "2026-12-01" }] },
    });
    expect(excluded).toEqual([]);
  });
});
