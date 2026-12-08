import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  HOST_RPC_METHODS,
  REMOTE_RPC_METHODS,
  WEB_ARTIFACT_FRAME,
  WEB_READ_ACTIONS,
  WEB_WRITE_ACTIONS,
  WORKSPACE_READ_ACTIONS,
  WORKSPACE_WRITE_ACTIONS,
} from "./actions";

const source = (path: string) =>
  readFileSync(resolve(__dirname, "../..", path), "utf8");

/** String literals in a Rust snippet, with `//` comments dropped. */
function literals(code: string): string[] {
  const bare = code.replace(/\/\/.*$/gm, "");
  return [...bare.matchAll(/"([^"\\]*)"/g)].map((match) => match[1]);
}

/** A `const NAME: [&str; N] = [...]` array, checked against its declared length. */
function rustStrArray(code: string, name: string): string[] {
  const found = new RegExp(
    `\\bconst ${name}: \\[&str; (\\d+)\\] = \\[([\\s\\S]*?)\\];`,
  ).exec(code);
  if (!found) throw new Error(`No const ${name} in the Rust source`);
  const values = literals(found[2]);
  expect(values, `${name} length`).toHaveLength(Number(found[1]));
  return values;
}

function rustMatchesArms(code: string, fn: string): string[] {
  const found = new RegExp(
    `fn ${fn}\\([^)]*\\) -> bool \\{\\s*matches!\\(\\s*\\w+,([\\s\\S]*?)\\)\\s*\\}`,
  ).exec(code);
  if (!found) throw new Error(`No matches! body in fn ${fn}`);
  return literals(found[1]);
}

/** `case "a.b":` labels of the host's RPC dispatch. */
function hostCases(code: string): string[] {
  const start = code.indexOf("switch (method) {");
  const end = code.indexOf('throw new Error("Unsupported host method")', start);
  if (start < 0 || end < 0) throw new Error("No host RPC switch");
  return [
    ...code.slice(start, end).matchAll(/case "([a-zA-Z]+\.[a-zA-Z]+)":/g),
  ].map((match) => match[1]);
}

/** Same members, each once, in any order. */
function expectSameSet(actual: readonly string[], expected: readonly string[]) {
  expect(new Set(actual).size, "duplicates").toBe(actual.length);
  expect([...actual].sort()).toEqual([...expected].sort());
}

describe("Rust and TypeScript contracts", () => {
  const webAccess = source("src-tauri/src/web_access.rs");
  const remote = source("src-tauri/src/remote.rs");

  it.each([
    ["READ_ACTIONS", WEB_READ_ACTIONS],
    ["WRITE_ACTIONS", WEB_WRITE_ACTIONS],
    ["WORKSPACE_READ_ACTIONS", WORKSPACE_READ_ACTIONS],
    ["WORKSPACE_WRITE_ACTIONS", WORKSPACE_WRITE_ACTIONS],
  ] as const)("web_access.rs %s matches", (name, expected) => {
    expectSameSet(rustStrArray(webAccess, name), expected);
  });

  it("web_access.rs serves the same artifact frame", () => {
    expect(webAccess).toContain(
      `const ARTIFACT_FRAME: &str = "${WEB_ARTIFACT_FRAME}";`,
    );
  });

  it("no action is both a read and a write", () => {
    const reads = new Set<string>([
      ...WEB_READ_ACTIONS,
      ...WORKSPACE_READ_ACTIONS,
      WEB_ARTIFACT_FRAME,
    ]);
    const writes = [...WEB_WRITE_ACTIONS, ...WORKSPACE_WRITE_ACTIONS];
    expect(writes.filter((action) => reads.has(action))).toEqual([]);
  });

  it("remote.rs forwards exactly REMOTE_RPC_METHODS", () => {
    expectSameSet(
      rustMatchesArms(remote, "supported_remote_method"),
      REMOTE_RPC_METHODS,
    );
  });

  it("the host answers exactly HOST_RPC_METHODS", () => {
    expectSameSet(hostCases(source("host/server.ts")), HOST_RPC_METHODS);
  });
});

describe("contract parsers", () => {
  it("drop comments and catch a stale declared length", () => {
    const code = 'const READ_ACTIONS: [&str; 2] = [\n  "a",\n  // "old"\n  "b",\n];';
    expect(rustStrArray(code, "READ_ACTIONS")).toEqual(["a", "b"]);
    expect(() =>
      rustStrArray(code.replace("2]", "3]"), "READ_ACTIONS"),
    ).toThrow();
    expect(() => rustStrArray(code, "WRITE_ACTIONS")).toThrow();
  });

  it("read a matches! allow-list and notice a missing method", () => {
    const code =
      'fn supported(method: &str) -> bool {\n    matches!(\n        method,\n        "a.b"\n            | "c.d"\n    )\n}';
    expect(rustMatchesArms(code, "supported")).toEqual(["a.b", "c.d"]);
    expect(() =>
      expectSameSet(rustMatchesArms(code, "supported"), ["a.b"]),
    ).toThrow();
  });
});
