import { describe, expect, it } from "vitest";
import { displayPath, folderSelected, matchesAny, selectFolders } from "../../src/mail/folders.ts";

describe("folder globs", () => {
  it("* stays within one level, ** crosses levels", () => {
    expect(matchesAny("Archiv/2025", ["Archiv/*"])).toBe(true);
    expect(matchesAny("Archiv/2025/Q1", ["Archiv/*"])).toBe(false);
    expect(matchesAny("Archiv/2025/Q1", ["Archiv/**"])).toBe(true);
    expect(matchesAny("Archiv", ["Archiv/**"])).toBe(false);
  });

  it("**/ also matches zero levels", () => {
    expect(matchesAny("Spam", ["**/Spam"])).toBe(true);
    expect(matchesAny("INBOX/Spam", ["**/Spam"])).toBe(true);
    expect(matchesAny("INBOX/Spamfilter", ["**/Spam"])).toBe(false);
  });

  it("matches literally otherwise (dots, spaces, brackets are not special)", () => {
    expect(matchesAny("Deleted Items", ["Deleted Items"])).toBe(true);
    expect(matchesAny("a.b", ["a.b"])).toBe(true);
    expect(matchesAny("axb", ["a.b"])).toBe(false);
    expect(matchesAny("[Gmail]/Sent Mail", ["[Gmail]/*"])).toBe(true);
  });

  it("treats a top-level INBOX case-insensitively, everything else case-sensitively", () => {
    expect(matchesAny("INBOX", ["inbox"])).toBe(true);
    expect(matchesAny("inbox/Sub", ["INBOX/*"])).toBe(true);
    expect(matchesAny("spam", ["Spam"])).toBe(false);
  });

  it("excludes win over includes", () => {
    expect(folderSelected("Spam", { include: ["**"], exclude: ["Spam"] })).toBe(false);
    expect(folderSelected("INBOX", { include: ["**"], exclude: ["Spam"] })).toBe(true);
  });

  it("selects a source's folders minus source and account exclusions", () => {
    const folders = ["INBOX", "unruh-de", "unruh-de/Archiv", "unruh-de/Spam", "other", "Trash"].map((name) => ({ name }));
    const picked = selectFolders(folders, { folders: ["unruh-de", "unruh-de/**"], exclude_folders: ["**/Spam"] }, { exclude_folders: ["Trash"] });
    expect(picked.map((f) => f.name)).toEqual(["unruh-de", "unruh-de/Archiv"]);
  });

  it("converts server paths to /-separated names", () => {
    expect(displayPath("INBOX.Archiv.2025", ".")).toBe("INBOX/Archiv/2025");
    expect(displayPath("Archiv/2025", "/")).toBe("Archiv/2025");
  });
});
