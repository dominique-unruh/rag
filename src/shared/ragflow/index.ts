/**
 * RAGFlow access for all commands: the `ragflow:` config section and a
 * connected client.
 */
import { z } from "zod";
import { configSection, type ConfigFile } from "../config.ts";
import { secretRefSchema, type Secrets } from "../secrets.ts";
import { Ragflow } from "./client.ts";

export * from "./client.ts";
export { isDocumentBusy, RagflowError } from "./http.ts";
export * from "./refs.ts";
export * from "./names.ts";

/** The `ragflow:` section of the joint config file. */
export const ragflowConfigSchema = z.strictObject({
  /** Server root, e.g. https://ragflow.example.org (without /api/v1). */
  base_url: z.url(),
  /** Where the API key comes from; usually `{keyring: ragflow_api_key}`. */
  api_key: secretRefSchema,
  /** Per-request timeout in seconds. */
  timeout: z.number().positive().default(120),
});
export type RagflowConfig = z.output<typeof ragflowConfigSchema>;

/** Read the `ragflow:` section, resolve the API key and return a client. */
export async function connectRagflow(config: ConfigFile, secrets: Secrets): Promise<Ragflow> {
  const section = configSection(config, "ragflow", ragflowConfigSchema);
  const apiKey = await secrets.get(section.api_key, `RAGFlow API key for ${section.base_url}`);
  return new Ragflow({ baseUrl: section.base_url, apiKey, timeoutMs: section.timeout * 1000 });
}
export * from "./maintenance.ts";
