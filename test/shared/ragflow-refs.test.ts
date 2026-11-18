import { describe, expect, it } from "vitest";
import { parseDocumentRef } from "../../src/shared/ragflow/index.ts";

const DS = "3658785b3d7546498080e07906ad0010";
const DOC = "ef6f5eaee3f143a78aac6c4e6cc3b062";

describe("parseDocumentRef", () => {
  it("reads the web UI's chunk-view URL", () => {
    expect(parseDocumentRef(`https://ragflow.example.org/chunk/parsed/chunks?id=${DS}&doc_id=${DOC}`)).toEqual({
      kind: "id",
      datasetId: DS,
      documentId: DOC,
    });
  });

  it("reads hash-routed URLs and other parameter names", () => {
    expect(parseDocumentRef(`https://rf.example.org/#/x?dataset_id=${DS}&doc_id=${DOC}`)).toMatchObject({ datasetId: DS, documentId: DOC });
    expect(parseDocumentRef(`https://rf.example.org/x?doc_id=${DOC}`)).toMatchObject({ datasetId: undefined, documentId: DOC });
  });

  it("reads <dataset>/<document> and bare ids", () => {
    expect(parseDocumentRef(`${DS}/${DOC}`)).toEqual({ kind: "id", datasetId: DS, documentId: DOC });
    expect(parseDocumentRef(` ${DOC} `)).toEqual({ kind: "id", datasetId: undefined, documentId: DOC });
  });

  it("leaves other text to the caller, and rejects URLs without a document", () => {
    expect(parseDocumentRef("<a@example.org>")).toEqual({ kind: "other", text: "<a@example.org>" });
    expect(() => parseDocumentRef("https://rf.example.org/dataset?id=x")).toThrow(/no document id/);
  });
});
