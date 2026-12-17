import tseslint from "typescript-eslint";

// Lint only, no type-aware rules: the type-aware ("recommendedTypeChecked")
// preset needs a full project service on every file, which costs seconds per
// run, and tsc --strict already checks the types. These rules catch defects
// the compiler cannot see: unused variables, impossible fallthrough, stray
// debug statements, and similar.
export default tseslint.config(
  {
    // test/** holds golden.ts and the stubs in test/stubs/: node runs them
    // directly with type stripping, like the service, so tsc outside this
    // project is their type gate, not lint.
    ignores: ["node_modules/**", "test/**"],
  },
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts", "bin/custom-tooling"],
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
);
