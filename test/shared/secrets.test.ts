import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type KeyringBackend, type Prompter, SecretNotFoundError, Secrets } from "../../src/shared/secrets.ts";

/** In-memory keyring recording every write. */
function fakeKeyring(initial: Record<string, string> = {}): KeyringBackend & { store: Map<string, string> } {
  const store = new Map(Object.entries(initial));
  return {
    store,
    get: (service, key) => store.get(`${service}/${key}`) ?? null,
    set: (service, key, value) => void store.set(`${service}/${key}`, value),
  };
}

/** Prompter with scripted answers; fails the test if asked more than scripted. */
function fakePrompter(secrets: string[], confirms: boolean[] = []): Prompter & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    askSecret: async (q) => {
      asked.push(q);
      const answer = secrets.shift();
      if (answer === undefined) throw new Error(`unexpected prompt: ${q}`);
      return answer;
    },
    confirm: async (q) => {
      asked.push(q);
      const answer = confirms.shift();
      if (answer === undefined) throw new Error(`unexpected confirm: ${q}`);
      return answer;
    },
  };
}

function tempDirWith(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "rag-secrets-"));
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(dir, name), content);
  return dir;
}

describe("Secrets", () => {
  it("prefers the keyring under service 'rag'", async () => {
    const keyring = fakeKeyring({ "rag/imap:h:u": "from-keyring" });
    const s = new Secrets({ keyring, prompter: fakePrompter([]), interactive: true });
    expect(await s.get({ keyring: "imap:h:u", file: "nope" }, "label")).toBe("from-keyring");
  });

  it("falls back to the first line of the file, relative to baseDir", async () => {
    const baseDir = tempDirWith({ key: "from-file\nsecond line\n" });
    const s = new Secrets({ keyring: fakeKeyring(), prompter: fakePrompter([]), interactive: true, baseDir });
    expect(await s.get({ keyring: "k", file: "key" }, "label")).toBe("from-file");
    expect(await s.get({ file: "key" }, "label")).toBe("from-file");
  });

  it("prompts last and stores the answer in the keyring", async () => {
    const keyring = fakeKeyring();
    const prompter = fakePrompter(["typed"]);
    const s = new Secrets({ keyring, prompter, interactive: true });
    expect(await s.get({ keyring: "k" }, "IMAP password")).toBe("typed");
    expect(keyring.store.get("rag/k")).toBe("typed");
    expect(prompter.asked).toEqual(["IMAP password: "]);
  });

  it("fails without prompting when not interactive", async () => {
    const s = new Secrets({ keyring: fakeKeyring(), prompter: fakePrompter([]), interactive: false });
    await expect(s.get({ keyring: "k" }, "label")).rejects.toThrow(SecretNotFoundError);
  });

  it("never prompts for a file-only reference", async () => {
    const s = new Secrets({ keyring: fakeKeyring(), prompter: fakePrompter([]), interactive: true, baseDir: tempDirWith({}) });
    await expect(s.get({ file: "missing" }, "label")).rejects.toThrow(/file missing/);
  });

  it("with reauth, replaces a stored secret when the user declines it", async () => {
    const keyring = fakeKeyring({ "rag/k": "old" });
    const s = new Secrets({ keyring, prompter: fakePrompter(["new"], [false]), interactive: true, reauth: true });
    expect(await s.get({ keyring: "k" }, "label")).toBe("new");
    expect(keyring.store.get("rag/k")).toBe("new");
  });

  it("does not leak the secret into error messages", async () => {
    const baseDir = tempDirWith({ empty: "\n" });
    const s = new Secrets({ keyring: fakeKeyring(), prompter: fakePrompter([]), interactive: false, baseDir });
    await expect(s.get({ keyring: "k", file: "empty" }, "label")).rejects.toThrow(/keyring entry "k", file empty/);
  });
});
