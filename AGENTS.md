# AGENTS.md

## Scope and local rules

- Active development targets **macOS + iPhone** only, with the **Claude Code, Antigravity and Mistral Vibe** providers. Do not add work for Windows or for providers that are not in use.
- There is no GitHub Actions CI budget. Do not wait for or watch CI runs; run verification locally.
- NEVER run `cargo fmt --all`: it reformats `vendor/codync` away from its upstream format. Check only the files you changed.

## Local verification

- Rust: `cargo test --manifest-path src-tauri/Cargo.toml` and `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
- Web: `NODE_OPTIONS=--no-experimental-webstorage npx vitest run`, `npx tsc --noEmit`, and `npx eslint <changed files>` (zero warnings in changed files)
- Host / MCP: `npm run test:host`, `npm run mcp:build && npm run test:mcp`
