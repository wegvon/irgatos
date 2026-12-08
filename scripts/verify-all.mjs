#!/usr/bin/env node
// Every local check in one run: web, host, MCP, then Rust clippy and tests.
// Never formats: `cargo fmt --all` would rewrite the vendored crates.
import { spawnSync } from "node:child_process";

const FLAG = "--no-experimental-webstorage";
// Node 22+ ships a webstorage global that breaks the DOM test environments;
// Node 20 has none and refuses the flag, so it is added only where allowed.
const inherited = process.env.NODE_OPTIONS ?? "";
const nodeOptions =
  process.allowedNodeEnvironmentFlags.has(FLAG) && !inherited.includes(FLAG)
    ? `${inherited} ${FLAG}`.trim()
    : inherited;
const env = { ...process.env, NODE_OPTIONS: nodeOptions };
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const manifest = ["--manifest-path", "src-tauri/Cargo.toml"];

const steps = [
  [npm, ["run", "check:web"]],
  [npm, ["run", "host:build"]],
  [npm, ["run", "test:host"]],
  [npm, ["run", "mcp:build"]],
  [npm, ["run", "test:mcp"]],
  ["cargo", ["clippy", ...manifest, "--all-targets", "--", "-D", "warnings"]],
  ["cargo", ["test", ...manifest]],
];

for (const [command, args] of steps) {
  console.log(`\n> ${command} ${args.join(" ")}`);
  const { status, error } = spawnSync(command, args, { stdio: "inherit", env });
  if (error) throw error;
  if (status !== 0) process.exit(status ?? 1);
}
