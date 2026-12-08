import { beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  credentialsFromBlob,
  keychainService,
  readClaudeUsage,
  resetClaudeCodeUsageCache,
  usageBodyFromStream,
} from "./usage";

function configWith(blob: unknown): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), "irgat-usage-"));
  writeFileSync(join(dir, ".credentials.json"), JSON.stringify(blob));
  return { CLAUDE_CONFIG_DIR: dir };
}

const noFetch = (() => {
  throw new Error("should not fetch");
}) as unknown as typeof fetch;

/** Claude Code could not be asked (not installed, not signed in). */
const noProbe = () => Promise.reject(new Error("no claude"));

const STREAM = [
  '{"type":"system","subtype":"init"}',
  JSON.stringify({
    type: "rate_limit_event",
    rate_limit_info: {
      status: "allowed",
      unifiedWindows: {
        five_hour: { utilization: 0.125, resetsAt: 1796697600, status: "allowed" },
        seven_day: { utilization: 0.04, resetsAt: 1796698800, status: "allowed" },
      },
    },
  }),
  '{"type":"result","subtype":"success"}',
].join("\n");

describe("readClaudeUsage", () => {
  beforeEach(() => resetClaudeCodeUsageCache());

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
    const result = await readClaudeUsage(
      { CLAUDE_CONFIG_DIR: dir },
      noFetch,
      undefined,
      noProbe,
    );
    expect(result.status).toBe("unavailable");
  });

  it("does not use an expired token", async () => {
    const env = configWith({
      claudeAiOauth: { accessToken: "t", expiresAt: 1_000 },
    });
    const result = await readClaudeUsage(env, noFetch, 1_000, noProbe);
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

  it("explains that a setup-token cannot read usage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "irgat-usage-"));
    const result = await readClaudeUsage(
      { CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_OAUTH_TOKEN: "t" },
      noFetch,
      undefined,
      noProbe,
    );
    expect(result.status).toBe("unavailable");
    expect(result.error).toMatch(/setup-token/);
  });

  it("maps a rejected token to a sign-in error", async () => {
    const env = configWith({ claudeAiOauth: { accessToken: "t" } });
    const fetchImpl = (async () =>
      new Response("no", { status: 403 })) as unknown as typeof fetch;
    const result = await readClaudeUsage(env, fetchImpl);
    expect(result).toMatchObject({ status: "error", httpStatus: 403 });
  });

  it("reads a setup-token machine's usage through Claude Code", async () => {
    const dir = mkdtempSync(join(tmpdir(), "irgat-usage-"));
    let runs = 0;
    const probe = async () => {
      runs += 1;
      return STREAM;
    };
    const env = { CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_OAUTH_TOKEN: "t" };
    const [a, b] = await Promise.all([
      readClaudeUsage(env, noFetch, 1_000, probe),
      readClaudeUsage(env, noFetch, 1_000, probe),
    ]);
    expect(a).toMatchObject({ status: "ok", httpStatus: 200 });
    expect(b).toEqual(a);
    expect(JSON.parse(a.body as string)).toEqual({
      five_hour: { utilization: 12.5, resets_at: "2026-12-08T02:40:00.000Z" },
      seven_day: { utilization: 4, resets_at: "2026-12-08T03:00:00.000Z" },
    });
    // Reused for five minutes, then asked again.
    await readClaudeUsage(env, noFetch, 1_000 + 4 * 60_000, probe);
    expect(runs).toBe(1);
    await readClaudeUsage(env, noFetch, 1_000 + 5 * 60_000, probe);
    expect(runs).toBe(2);
  });

  it("asks Claude Code when the stored login has ended", async () => {
    const env = configWith({ claudeAiOauth: { accessToken: "t", expiresAt: 1_000 } });
    const result = await readClaudeUsage(env, noFetch, 1_000, async () => STREAM);
    expect(result.status).toBe("ok");
  });

  it("keeps using a valid stored login without running Claude Code", async () => {
    const env = configWith({ claudeAiOauth: { accessToken: "t", expiresAt: 10_000 } });
    const fetchImpl = (async () =>
      new Response('{"five_hour":{"utilization":1}}', { status: 200 })) as unknown as typeof fetch;
    const result = await readClaudeUsage(env, fetchImpl, 1_000, () => {
      throw new Error("should not run claude");
    });
    expect(result.status).toBe("ok");
  });

  it("ignores a stream without plan windows", () => {
    expect(usageBodyFromStream('{"type":"result"}\nnot json')).toBeUndefined();
    expect(
      usageBodyFromStream(
        '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed"}}',
      ),
    ).toBeUndefined();
  });
});
