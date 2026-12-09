# AGENTS.md

## Scope and local rules

- Active development targets **macOS + iPhone** only, with the **Claude Code, Antigravity and Mistral Vibe** providers. Do not add work for Windows or for providers that are not in use.
- There is no GitHub Actions CI budget. Do not wait for or watch CI runs; run verification locally.
- NEVER run `cargo fmt --all`: it reformats `vendor/codync` away from its upstream format. Check only the files you changed.

## Local verification

- Rust: `cargo test --manifest-path src-tauri/Cargo.toml` and `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
- Web: `NODE_OPTIONS=--no-experimental-webstorage npx vitest run`, `npx tsc --noEmit`, and `npx eslint <changed files>` (zero warnings in changed files)
- Host / MCP: `npm run test:host`, `npm run mcp:build && npm run test:mcp`

## Visual previews

- `npx vite --host 127.0.0.1 --port 1436` then open `tests/browser/app-preview.html?project=1&ui=studio&palette=ember` (add `&scheme=light`; `ui` is `classic`, `v2` or `studio`). `tests/browser/theme-preview.html` takes the same `ui`/`palette`/`scheme` params for a transcript. Restart Vite after adding a new CSS `@import`: the Tailwind plugin caches a failed resolve.
- Interface looks live in `src/styles/v2.css` / `src/styles/studio.css`, every selector behind `html.ui-v2` / `html.ui-studio` (`appearance.test.ts` enforces Studio's scope). They load before `index.css`'s own rules, so a look's selector must out-rank the rule it replaces.
