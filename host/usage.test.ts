import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { credentialsFromBlob, keychainService, readClaudeUsage } from "./usage";

function configWith(blob: unknown): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), "irgat-usage-"));
  writeFileSync(join(dir, ".credentials.json"), JSON.stringify(blob));
  return { CLAUDE_CONFIG_DIR: dir };
}

const noFetch = (() => {
  throw new Error("should not fetch");
}) as unknown as typeof fetch;

describe("readClaudeUsage", () => {
  it("keys a named config directory to its own Keychain entry", () => {
    // Same derivation as `claude_keychain_service` in src-tauri/src/rate_limits.rs.
    expect(keychainService({})).toBe("Claude Code-credentials");
    expect(keychainService({ CLAUDE_CONFIG_DIR: "  " })).toBe(
      "Claude Code-credentials",
    );
    expect(keychainService({ CLAUDE_CONFIG_DIR: "/tmp/account-b" })).toMatch(
      /^Claude Code-credentials-[0-9a-f]{8}$/,
    );
    // The exact value the Rust side asserts for the same directory.
    expect(keychainService({ CLAUDE_CONFIG_DIR: "/tmp/profile" })).toBe(
      "Claude Code-credentials-902e721c",
    );
    expect(
      keychainService({ CLAUDE_CONFIG_DIR: "/tmp/account-b" }),
    ).not.toBe(keychainService({ CLAUDE_CONFIG_DIR: "/tmp/account-c" }));
  });

  it("reads the token from Claude Code's credentials file", () => {
    expect(
      credentialsFromBlob(
        JSON.stringify({ claudeAiOauth: { accessToken: " t ", expiresAt: 5 } }),
      ),
    ).toEqual({ accessToken: "t", expiresAt: 5 });
    expect(credentialsFromBlob("{}")).toBeUndefined();
    expect(credentialsFromBlob("not json")).toBeUndefined();
  });

  it("reports a machine with no login as unavailable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "irgat-usage-"));
    const result = await readClaudeUsage({ CLAUDE_CONFIG_DIR: dir }, noFetch);
    expect(result.status).toBe("unavailable");
  });

  it("does not use an expired token", async () => {
    const env = configWith({
      claudeAiOauth: { accessToken: "t", expiresAt: 1_000 },
    });
    const result = await readClaudeUsage(env, noFetch, 1_000);
    expect(result).toMatchObject({ status: "error", httpStatus: 401 });
  });

  it("returns the usage body and sends the token only to Anthropic", async () => {
    const env = configWith({
      claudeAiOauth: { accessToken: "secret", expiresAt: 10_000 },
    });
    const calls: [string, RequestInit | undefined][] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      return new Response('{"five_hour":{"utilization":12}}', { status: 200 });
    }) as unknown as typeof fetch;
    const result = await readClaudeUsage(env, fetchImpl, 1_000);
    expect(result).toMatchObject({ status: "ok", body: '{"five_hour":{"utilization":12}}' });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(calls[0][0]).toBe("https://api.anthropic.com/api/oauth/usage");
    expect(
      (calls[0][1]?.headers as Record<string, string>).Authorization,
    ).toBe("Bearer secret");
  });

  it("maps a rejected token to a sign-in error", async () => {
    const env = configWith({ claudeAiOauth: { accessToken: "t" } });
    const fetchImpl = (async () =>
      new Response("no", { status: 403 })) as unknown as typeof fetch;
    const result = await readClaudeUsage(env, fetchImpl);
    expect(result).toMatchObject({ status: "error", httpStatus: 403 });
  });
});
