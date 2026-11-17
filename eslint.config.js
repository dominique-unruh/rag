// ESLint config. Besides the usual TypeScript rules it enforces the module
// boundaries from PLAN.md §2:
//   - src/shared/ must not import from any command directory;
//   - a command (src/<command>/) may import src/shared/ but no other command.
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

// Command directories under src/. Add new commands here so the boundary rule
// covers them.
const COMMANDS = ["mail"];

/** Import patterns that reach into any command directory except `allowed`. */
function otherCommands(allowed) {
  return COMMANDS.filter((c) => c !== allowed).map((c) => ({
    group: [`**/${c}/**`, `**/${c}`],
    message: `Commands are independent: do not import from src/${c}/. Move shared concepts to src/shared/ (as a clean API).`,
  }));
}

export default tseslint.config(
  { ignores: ["node_modules/", ".tmp/", "old/", "secrets/", ".devcontainer/"] },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    // Plain JS files (configs, fixture generators) run under Node.
    files: ["**/*.js", "**/*.mjs"],
    languageOptions: { globals: globals.node },
  },
  {
    // Tests assert presence with expect() and then use the value; `!` is fine there.
    files: ["test/**/*.ts"],
    rules: { "@typescript-eslint/no-non-null-assertion": "off" },
  },
  {
    files: ["src/shared/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: COMMANDS.map((c) => ({
            group: [`**/${c}/**`, `**/${c}`],
            message: "src/shared/ must not depend on any command.",
          })),
        },
      ],
    },
  },
  ...COMMANDS.map((command) => ({
    files: [`src/${command}/**/*.ts`],
    rules: {
      "no-restricted-imports": ["error", { patterns: otherCommands(command) }],
    },
  })),
);
