import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Sandbox tests talk to the real RAGFlow sandbox account; they only run
    // when explicitly requested (npm run test:sandbox).
    exclude: process.env["RAG_SANDBOX_TESTS"] ? [] : ["test/sandbox/**"],
  },
});
