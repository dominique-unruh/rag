import { describe, expect, it } from "vitest";
import { cleanNamePart, nameLength, Ragflow, truncateName } from "../../src/shared/ragflow/index.ts";

describe("document names", () => {
  it("counts and cuts by characters, never splitting one", () => {
    expect(nameLength("aÜ😀")).toBe(3);
    expect(truncateName("aÜ😀b", 3)).toBe("aÜ😀");
    expect(truncateName("abc", 10)).toBe("abc");
  });

  it("cleans parts: no quotes, slashes, control characters", () => {
    expect(cleanNamePart(' Re: "Antrag"\r\n a/b\\c ')).toBe("Re: 'Antrag' a b c");
  });

  it("refuses names RAGFlow would mangle, before sending anything", async () => {
    const fetchFn = (async () => {
      throw new Error("must not be called");
    }) as typeof fetch;
    const ds = new Ragflow({ baseUrl: "https://rf.example.org", apiKey: "k", fetch: fetchFn }).dataset("ds");
    const data = new Uint8Array();
    await expect(ds.upload([{ name: 'a "b".md', data }])).rejects.toThrow(/contains "/);
    await expect(ds.upload([{ name: `${"ü".repeat(253)}.md`, data }])).rejects.toThrow(/longer than 255/);
  });
});
