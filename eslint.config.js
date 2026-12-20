import tseslint from "typescript-eslint";

// Lint only, no type-aware rules: the type-aware ("recommendedTypeChecked")
// preset needs a full project service on every file, which costs seconds per
// run, and tsc --strict already checks the types. These rules catch defects
// the compiler cannot see: unused variables, impossible fallthrough, stray
// debug statements, and similar.
export default tseslint.config(
  {
    // The three Orca-managed extensions are exempt from lint by name.
    // Orca may overwrite them at any time, and an overwrite must never
    // fail the lint stage. They are also excluded from every tsconfig
    // project, so no check stage reads them.
    ignores: [
      "node_modules/**",
      "custom-tooling/node_modules/**",
      "extensions/orca-agent-status.ts",
      "extensions/orca-prefill.ts",
      "extensions/orca-titlebar-spinner.ts",
    ],
  },
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    rules: {
      // Warn, not error, for now: this tree may carry pre-existing dead
      // definitions. Warnings keep them visible in every lint run without
      // blocking work here. Raise this to "error" once they are gone.
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { varsIgnorePattern: "^_", argsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
    },
  },
  {
    // bin/custom-tooling has no extension. Lint it with the TypeScript
    // parser, as the old custom-tooling config did. tsc cannot include it.
    files: ["custom-tooling/bin/custom-tooling"],
    languageOptions: { parser: tseslint.parser },
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { varsIgnorePattern: "^_", argsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
    },
  },
);
