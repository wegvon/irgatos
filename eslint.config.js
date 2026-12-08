import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

/**
 * Deliberately narrow: the repo already relies on `tsc` and the test suite for
 * everything else, and the only rule the source suppresses by hand is
 * `react-hooks/exhaustive-deps`. Enabling just that one keeps the existing
 * `eslint-disable` comments meaningful without a repo-wide style migration.
 *
 * `npm run lint` runs with `--max-warnings 0`: the source is clean, so any
 * new violation fails.
 */
export default [
  {
    ignores: ["dist/**", "build/**", "node_modules/**", "src-tauri/**"],
  },
  {
    files: ["src/**/*.{ts,tsx}"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        ecmaVersion: "latest",
        sourceType: "module",
        ecmaFeatures: { jsx: true },
      },
    },
    plugins: { "react-hooks": reactHooks },
    rules: { "react-hooks/exhaustive-deps": "warn" },
  },
];
