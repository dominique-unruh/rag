import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ConfigError, configSection, loadConfigFile, resolveConfigPath } from "../../src/shared/config.ts";

/** Write `text` to a fresh temp dir's config.yaml and return its path. */
function writeConfig(text: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "rag-config-"));
  const file = path.join(dir, "config.yaml");
  writeFileSync(file, text);
  return file;
}

const schema = z.strictObject({ host: z.string(), port: z.number().default(993) });

describe("loadConfigFile / configSection", () => {
  it("returns a validated section with defaults applied", () => {
    const config = loadConfigFile(writeConfig("mail:\n  host: imap.example.org\nother: {x: 1}\n"));
    expect(configSection(config, "mail", schema)).toEqual({ host: "imap.example.org", port: 993 });
  });

  it("ignores sections that belong to other commands", () => {
    const config = loadConfigFile(writeConfig("mail:\n  host: h\nzulip:\n  whatever: [1, 2]\n"));
    expect(() => configSection(config, "mail", schema)).not.toThrow();
  });

  it("reports unknown keys and names the section", () => {
    const config = loadConfigFile(writeConfig("mail:\n  host: h\n  hots: typo\n"));
    expect(() => configSection(config, "mail", schema)).toThrow(/invalid "mail:" section[\s\S]*hots/);
  });

  it("reports a missing section", () => {
    const config = loadConfigFile(writeConfig("ragflow: {}\n"));
    expect(() => configSection(config, "mail", schema)).toThrow(ConfigError);
  });

  it("rejects a file that is not a mapping", () => {
    expect(() => loadConfigFile(writeConfig("- a\n- b\n"))).toThrow(/mapping/);
  });

  it("rejects a missing file", () => {
    expect(() => loadConfigFile("/nonexistent/config.yaml")).toThrow(/cannot read/);
  });
});

describe("resolveConfigPath", () => {
  it("resolves relative paths against the config file's directory", () => {
    const file = writeConfig("{}");
    const config = loadConfigFile(file);
    expect(resolveConfigPath(config, "secrets/key")).toBe(path.join(path.dirname(file), "secrets/key"));
  });

  it("expands ~", () => {
    const config = loadConfigFile(writeConfig("{}"));
    expect(resolveConfigPath(config, "~/x")).toBe(path.join(homedir(), "x"));
  });
});
