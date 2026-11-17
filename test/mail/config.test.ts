import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfigFile } from "../../src/shared/config.ts";
import { DEFAULT_MAIL_LINK_BASE, loadMailConfig, passwordRef } from "../../src/mail/config.ts";

function load(yaml: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "rag-mailcfg-"));
  writeFileSync(path.join(dir, "config.yaml"), yaml);
  return loadMailConfig(loadConfigFile(path.join(dir, "config.yaml")));
}

const minimal = `
mail:
  accounts:
    a: { host: imap.example.org, username: alice }
  datasets:
    d:
      name: "Mail – test"
      sources: [ { account: a } ]
`;

describe("mail config", () => {
  it("fills in defaults", () => {
    const cfg = load(minimal);
    expect(cfg.parallelism).toBe(4);
    expect(cfg.mail_link_base).toBe(DEFAULT_MAIL_LINK_BASE);
    expect(cfg.accounts["a"]).toMatchObject({ security: "tls", auth: "password", exclude_folders: [] });
    expect(cfg.datasets["d"]).toMatchObject({
      quotes: "trim-if-parent-known",
      excerpt: { target: 800, min: 200, max: 1000 },
      min_image_bytes: 4096,
      vision: true,
      sources: [{ account: "a", folders: ["**"], exclude_folders: [] }],
    });
  });

  it("uses the old keyring entry name for passwords by default", () => {
    const cfg = load(minimal);
    expect(passwordRef(cfg.accounts["a"]!)).toEqual({ keyring: "imap:imap.example.org:alice" });
  });

  it("rejects a source with an unknown account", () => {
    expect(() => load(minimal.replace("{ account: a }", "{ account: b }"))).toThrow(/unknown account "b"/);
  });

  it("rejects typos in keys", () => {
    expect(() => load(minimal.replace("username: alice", "usrname: alice"))).toThrow(/usrname/);
  });
});
