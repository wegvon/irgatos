# AGENTS.md

## Scope and local rules

- Active development targets **macOS + iPhone** only, with the **Claude Code, Antigravity and Mistral Vibe** providers. Do not add work for Windows or for providers that are not in use.
- There is no GitHub Actions CI budget. Do not wait for or watch CI runs; run verification locally.
- NEVER run `cargo fmt --all`: it reformats files you did not touch. Check only the files you changed.

## Local verification

- Rust: `cargo test --manifest-path src-tauri/Cargo.toml` and `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
- Web: `NODE_OPTIONS=--no-experimental-webstorage npx vitest run`, `npx tsc --noEmit`, and `npx eslint <changed files>` (zero warnings in changed files)
- Host / MCP: `npm run test:host`, `npm run mcp:build && npm run test:mcp`

## Visual previews

- `npx vite --host 127.0.0.1 --port 1436` then open `tests/browser/app-preview.html?project=1&ui=studio&palette=ember` (add `&scheme=light`; `ui` is `classic`, `v2` or `studio`). `tests/browser/theme-preview.html` takes the same `ui`/`palette`/`scheme` params for a transcript. Restart Vite after adding a new CSS `@import`: the Tailwind plugin caches a failed resolve.
- Interface looks live in `src/styles/v2.css` / `src/styles/studio.css`, every selector behind `html.ui-v2` / `html.ui-studio` (`appearance.test.ts` enforces Studio's scope). They load before `index.css`'s own rules, so a look's selector must out-rank the rule it replaces.

## Architecture guardrails

- **God-file freeze:** Do not add new feature state, `useEffect` listeners, business logic, or large JSX blocks to `src/app/App.tsx`, `src/app/controllers/sessionController.ts`, or `src/app/shell/Sidebar.tsx`. Implement new behavior inside `src/features/<feature>/` (dedicated hooks, state, and components) and wire it into the shell with minimal glue. When you must edit one of these files, leave it smaller than you found it by extracting a self-contained hook or helper when practical.
- **File size ceiling:** Keep newly created TS/TSX files under ~500 lines and Rust files under ~1,500 lines. When extending an already-large Rust module (`kanban.rs`, `mail.rs`, `notes.rs`, `ideas.rs`, `web_access.rs`, etc.), split new work into submodules (`<module>/mod.rs`) instead of growing a single file further.
- **Styles:** Do not append new feature styles to `src/styles/index.css`. Prefer Tailwind utilities or feature-scoped stylesheets.
- **Data safety & backwards compatibility:** Persistent local stores (`tasks.json`, `notes`, `kanban`, `ideas`, `mail`, `session_store`, `memory_bear`, `secrets`) hold live personal/business data. Use atomic writes (write to temp file + rename), keep schema additions backwards-compatible (`#[serde(default)]` / optional fields), and add a read/write migration test whenever changing a persisted format.
- **24/7 core isolation:** Changes to workspace surfaces (Mail, Feed, Ideas, Notes, Kanban) must never stall or crash the 24/7 agent/duty core (`local_engine.rs`, `duty.rs`, `harness/`, `worktrees.rs`). Keep background loops fault-isolated.
- **Remote host updates (`Update Host` button):** Whenever you add a feature or protocol change in `host/` (or add a capability to `environment.describe` in `host/server.ts`), you MUST also wire the outdated-host check and status label in `src/features/connections/ui/ConnectionsSettings.tsx` AND add a test in `src/features/connections/ui/ConnectionsSettings.test.ts` verifying that **Update Host** appears when an SSH host lacks the capability and clears once it has it. Never ship a `host/` feature without making **Update Host** appear in Connections.
- **Incremental refactors only:** Never attempt a big-bang rewrite of a large monolith in one pass. Split structural cleanups into small, independently tested slices that pass local verification after each step.

## Versioning, Releases & Changelog

- **Changelog on every change:** Every user-facing feature, behavior change, or bug fix MUST add a concise entry under `## [Unreleased]` in `CHANGELOG.md` (`Added`, `Changed`, `Fixed`, or `Removed`).
- **Bump & tag on every release/update:** Do not ship or rebuild a new local app update (`npm run update:local` / `Irgatos-Guncelle.command`) without bumping the version (semver starting from `2.0.0`: `patch` for fixes, `minor` for features, `major` for breaking/milestone jumps).
- **Release checklist:**
  1. Run `npm run version:bump -- <patch|minor|major|x.y.z>` (updates `package.json`, `src-tauri/tauri.conf.json`, `Cargo.toml`, lockfiles, and moves `## [Unreleased]` into `## [<version>] - YYYY-MM-DD` in `CHANGELOG.md`).
  2. Verify with `npm run version:check`.
  3. Commit as `release: v<x.y.z>` and create the git tag `git tag v<x.y.z>`.
  4. Push branch and tag together (`git push origin <branch> v<x.y.z>`).
