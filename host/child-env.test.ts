import { afterEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import {
  HostChildBackend,
  hostChildOptionsFromEnv,
  providerChildEnv,
} from "./child-backend";
import { forkClaudeTranscript } from "./claude-accounts";

const directories: string[] = [];
const temp = (prefix: string) => {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
};
afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

it("always sets GOG_GMAIL_NO_SEND=1 after the agent's own environment", () => {
  const env = providerChildEnv(
    { GOG_GMAIL_NO_SEND: "0", PATH: "/bin" },
    undefined,
  );
  expect(env).toMatchObject({ GOG_GMAIL_NO_SEND: "1", IRGAT_HOST: "1", PATH: "/bin" });
});

it("scopes a named Claude account with CLAUDE_CONFIG_DIR", () => {
  const root = temp("irgat-accounts-");
  vi.stubEnv("IRGAT_PROVIDER_ACCOUNTS_DIR", root);
  const env = providerChildEnv(
    { ANTHROPIC_API_KEY: "sk-test", CLAUDE_CODE_OAUTH_TOKEN: "t", HOME: "/home/x" },
    { provider: "claude", id: "work" },
  );
  expect(env.CLAUDE_CONFIG_DIR).toBe(join(root, "claude", "work"));
  expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(join(root, "claude", "work"));
  expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
  expect(env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
  expect(env.GOG_GMAIL_NO_SEND).toBe("1");
  expect(providerChildEnv({}, { provider: "claude", id: "default" })).not.toHaveProperty(
    "CLAUDE_CONFIG_DIR",
  );
  expect(() => providerChildEnv({}, { provider: "codex", id: "work" })).toThrow(
    "only supported for Claude",
  );
  expect(() => providerChildEnv({}, { provider: "claude", id: "../escape" })).toThrow(
    "Invalid provider account id",
  );
});

it("passes control grants and commit_guard hooks only when configured", () => {
  const inherited = {
    IRGAT_CONTROL_TOKEN: "leaked",
    IRGAT_HOST_CONTROL_TOKEN: "host-only",
    IRGAT_SESSION_ID: "inherited",
    GIT_CONFIG_COUNT: "2",
  };
  const bare = providerChildEnv(inherited, undefined);
  expect(bare).not.toHaveProperty("IRGAT_CONTROL_TOKEN");
  expect(bare).not.toHaveProperty("IRGAT_HOST_CONTROL_TOKEN");
  expect(bare).not.toHaveProperty("IRGAT_SESSION_ID");
  expect(bare.GIT_CONFIG_COUNT).toBe("2");
  const options = hostChildOptionsFromEnv({
    IRGAT_HOST_CONTROL_ENDPOINT: "http://127.0.0.1:4000",
    IRGAT_HOST_CONTROL_TOKEN: "control",
    IRGAT_HOST_APP_ENDPOINT: "http://127.0.0.1:4000",
    IRGAT_HOST_APP_TOKEN: "app",
    IRGAT_HOST_COMMIT_GUARD_HOOKS: "/data/git-hooks",
  });
  const env = providerChildEnv(inherited, undefined, options);
  expect(env).toMatchObject({
    IRGAT_CONTROL_ENDPOINT: "http://127.0.0.1:4000",
    IRGAT_CONTROL_TOKEN: "control",
    IRGAT_APP_TOKEN: "app",
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_2: "core.hooksPath",
    GIT_CONFIG_VALUE_2: "/data/git-hooks",
    GOG_GMAIL_NO_SEND: "1",
  });
  expect(env).not.toHaveProperty("IRGAT_HOST_CONTROL_TOKEN");
  expect(hostChildOptionsFromEnv({ IRGAT_HOST_CONTROL_ENDPOINT: "x" })).toEqual({});
});

it("spawns providers with the guarded, account-scoped environment", async () => {
  const directory = temp("irgat-child-env-");
  vi.stubEnv("IRGAT_PROVIDER_ACCOUNTS_DIR", join(directory, "accounts"));
  vi.stubEnv("GOG_GMAIL_NO_SEND", "0");
  const file = join(directory, "provider.cjs");
  writeFileSync(
    file,
    "console.log(JSON.stringify({ gog: process.env.GOG_GMAIL_NO_SEND, claude: process.env.CLAUDE_CONFIG_DIR, control: process.env.IRGAT_CONTROL_TOKEN, session: process.env.IRGAT_SESSION_ID }))",
  );
  const grants = createServer((socket) => {
    let raw = "";
    socket.on("data", (chunk) => {
      raw += chunk.toString("utf8");
      if (!raw.includes("\n")) return;
      const request = JSON.parse(raw);
      expect(request).toMatchObject({ namespace: "engine", action: "session.grant", sessionId: "env", token: "bootstrap" });
      socket.end(`${JSON.stringify({ ok: true, result: { token: "session-grant" } })}\n`);
    });
  });
  await new Promise<void>((resolve) => grants.listen(0, "127.0.0.1", resolve));
  const endpoint = `127.0.0.1:${(grants.address() as AddressInfo).port}`;
  const options = {
    control: { endpoint, token: "bootstrap" },
    app: { endpoint, token: "bootstrap" },
  };
  const backend = new HostChildBackend({}, options);
  let output: Record<string, string> | undefined;
  const stop = await backend.listen<{ line: string }>("harness-stdout", ({ payload }) => {
    output = JSON.parse(payload.line) as Record<string, string>;
  });
  try {
    await backend.invoke("harness_spawn", {
      sessionId: "env",
      command: file,
      args: [],
      cwd: directory,
      account: { provider: "claude", id: "work" },
    });
    await vi.waitFor(() => expect(output).toBeTruthy());
    expect(output).toEqual({
      gog: "1",
      claude: join(directory, "accounts", "claude", "work"),
      control: "session-grant",
      session: "env",
    });
  } finally {
    stop();
    await backend.close();
    await new Promise<void>((resolve) => grants.close(() => resolve()));
  }
});

it("forks a Claude transcript up to a kept turn, as the desktop does", async () => {
  const config = temp("irgat-claude-config-");
  vi.stubEnv("CLAUDE_CONFIG_DIR", config);
  const project = join(config, "projects", "-repo");
  mkdirSync(project, { recursive: true });
  const prompt = (text: string) => ({ type: "user", sessionId: "src", message: { content: text } });
  const lines = [
    prompt("First question"),
    { type: "assistant", sessionId: "src", message: { content: [{ type: "text", text: "A1" }] } },
    { type: "user", sessionId: "src", message: { content: [{ type: "tool_result" }] } },
    prompt("Second question"),
    { type: "assistant", sessionId: "src", message: { content: [] } },
  ];
  writeFileSync(join(project, "src.jsonl"), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n{torn`);
  const fork = await forkClaudeTranscript({
    providerSessionId: "src",
    keepTurns: 1,
    nextPrompt: "Second question",
  });
  expect(fork).toMatch(/^[0-9a-f-]{36}$/);
  const copied = readFileSync(join(project, `${fork}.jsonl`), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { sessionId: string });
  expect(copied).toHaveLength(3);
  expect(copied.every((line) => line.sessionId === fork)).toBe(true);
  // The cut must land on the prompt Irgatos shows next.
  expect(
    await forkClaudeTranscript({ providerSessionId: "src", keepTurns: 1, nextPrompt: "Other" }),
  ).toBeNull();
  expect(await forkClaudeTranscript({ providerSessionId: "src", keepTurns: 5 })).toBeNull();
  expect(await forkClaudeTranscript({ providerSessionId: "missing" })).toBeNull();
  await expect(forkClaudeTranscript({ providerSessionId: "../x" })).rejects.toThrow("Invalid");
});

it("shares the desktop's MCP servers only with a local engine", async () => {
  const directory = temp("irgat-shared-mcp-");
  const file = join(directory, "shared-mcp.json");
  const launch = { name: "executor", command: "/app/irgatos", args: ["mcp-bridge", "1"], env: [["IRGAT_MCP_TOKEN", "t"]] };
  writeFileSync(file, JSON.stringify([launch]));
  const options = hostChildOptionsFromEnv({ IRGAT_HOST_SHARED_MCP_FILE: file });
  expect(options).toEqual({ sharedMcpFile: file });
  expect(await new HostChildBackend({}, options).invoke("shared_mcp_specs")).toEqual([launch]);
  // A remote host has no desktop bridge.
  expect(await new HostChildBackend().invoke("shared_mcp_specs")).toEqual([]);
  writeFileSync(file, "not json");
  expect(await new HostChildBackend({}, options).invoke("shared_mcp_specs")).toEqual([]);
  // The file's path never reaches a provider process.
  expect(providerChildEnv({ IRGAT_HOST_SHARED_MCP_FILE: file }, undefined)).not.toHaveProperty(
    "IRGAT_HOST_SHARED_MCP_FILE",
  );
});
