/**
 * The joint configuration file.
 *
 * All commands share one YAML file (default `config.yaml` in the working
 * directory, overridable via `$RAG_CONFIG` or an explicit path). Each command
 * owns one top-level section (`mail:`, later `documents:`, …); cross-command
 * settings such as `ragflow:` live in their own sections. A command validates
 * only the sections it reads, so adding a section for one command never breaks
 * another.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

/** Raised for a missing, unreadable or invalid configuration. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

/** A loaded (but not yet validated) configuration file. */
export interface ConfigFile {
  /** Absolute path of the file. */
  readonly path: string;
  /** The parsed top-level mapping; sections are validated on access. */
  readonly data: Readonly<Record<string, unknown>>;
}

/** Environment variable that overrides the default config file location. */
export const CONFIG_ENV_VAR = "RAG_CONFIG";

/**
 * Read and parse the config file.
 *
 * Resolution order for the location: the explicit `file` argument, then
 * `$RAG_CONFIG`, then `./config.yaml`. Only the YAML syntax and the top-level
 * shape (a mapping) are checked here; sections are validated by
 * {@link configSection} when a command asks for them.
 */
export function loadConfigFile(file?: string): ConfigFile {
  const location = path.resolve(file ?? process.env[CONFIG_ENV_VAR] ?? "config.yaml");
  let text: string;
  try {
    text = readFileSync(location, "utf8");
  } catch (err) {
    throw new ConfigError(`cannot read config file ${location}: ${(err as Error).message}`);
  }
  let data: unknown;
  try {
    data = parseYaml(text);
  } catch (err) {
    throw new ConfigError(`config file ${location} is not valid YAML: ${(err as Error).message}`);
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new ConfigError(`config file ${location} must contain a mapping at the top level`);
  }
  return { path: location, data: data as Record<string, unknown> };
}

/**
 * Validate and return one top-level section.
 *
 * `schema` should be strict (`z.strictObject`) so typos in keys are reported
 * instead of silently ignored. Errors name the file and the section and list
 * every problem, so the user can fix the config in one go.
 */
export function configSection<S extends z.ZodType>(
  config: ConfigFile,
  key: string,
  schema: S,
): z.output<S> {
  if (!(key in config.data)) {
    throw new ConfigError(`config file ${config.path} has no "${key}:" section`);
  }
  const result = schema.safeParse(config.data[key]);
  if (!result.success) {
    throw new ConfigError(
      `invalid "${key}:" section in ${config.path}:\n${z.prettifyError(result.error)}`,
    );
  }
  return result.data;
}

/**
 * Resolve a path written in the config file.
 *
 * `~` and `~/…` expand to the home directory; other relative paths are taken
 * relative to the config file's directory (not the working directory), so a
 * config behaves the same no matter where the command is started from.
 */
export function resolveConfigPath(config: ConfigFile, p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return path.join(homedir(), p.slice(2));
  return path.resolve(path.dirname(config.path), p);
}
