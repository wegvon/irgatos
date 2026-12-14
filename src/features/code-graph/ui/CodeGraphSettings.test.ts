// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodeGraphEnv, CodeGraphStatus } from "../model/codeGraph";

const invoke = vi.fn();
const ask = vi.fn(async (..._args: unknown[]) => true);
const listeners = new Map<string, (event: { payload: unknown }) => void>();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
  convertFileSrc: (id: string, scheme: string) => `${scheme}://localhost/${id}`,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (
    name: string,
    handler: (event: { payload: unknown }) => void,
  ) => {
    listeners.set(name, handler);
    return () => listeners.delete(name);
  },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  ask: (...args: unknown[]) => ask(...args),
}));

import { CodeGraphSettings, codeGraphEnvLine } from "./CodeGraphSettings";
import { codeGraphHeaderAction } from "./CodeGraphHeaderButton";

const ROOT = "/Users/me/app";
const env = (over: Partial<CodeGraphEnv> = {}): CodeGraphEnv => ({
  uvPath: "/opt/homebrew/bin/uv",
  graphifyPath: "/Users/me/.local/bin/graphify",
  mcpPath: "/Users/me/.local/bin/graphify-mcp",
  installed: true,
  installing: false,
  ...over,
});
const ready: CodeGraphStatus = {
  root: ROOT,
  state: "ready",
  nodes: 6,
  edges: 8,
  communities: 2,
  updatedAt: Date.now(),
  lastError: null,
  hasHtml: true,
  hasReport: true,
  graphId: "a".repeat(64),
};

let host: HTMLDivElement;
let root: Root;

function answer(overrides: Record<string, unknown> = {}) {
  invoke.mockImplementation(async (command: string) => {
    if (command in overrides) return overrides[command];
    if (command === "code_graph_settings")
      return { enabled: true, autoRefreshMinutes: 30 };
    if (command === "code_graph_env_status") return env();
    if (command === "code_graph_status") return [ready];
    return undefined;
  });
}

async function render() {
  await act(async () => {
    root.render(createElement(CodeGraphSettings, { cwd: ROOT, recents: [] }));
  });
  await act(async () => {});
}

const button = (name: string) =>
  [...host.querySelectorAll("button")].find(
    (el) => el.textContent?.trim() === name,
  );

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  invoke.mockReset();
  listeners.clear();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("CodeGraphSettings", () => {
  it("shows a ready project with its stats and actions", async () => {
    answer();
    await render();
    expect(host.textContent).toContain("6 nodes, 8 edges, 2 communities");
    expect(button("Update")).toBeTruthy();
    expect(button("Open Graph")).toBeTruthy();
    expect(button("Install")).toBeUndefined();
    expect(
      host.querySelector('[role="radio"][aria-checked="true"]')?.textContent,
    ).toBe("30 dk");
  });

  it("offers a one-click install when Graphify is missing", async () => {
    answer({
      code_graph_env_status: env({
        installed: false,
        graphifyPath: null,
        mcpPath: null,
      }),
      code_graph_status: [{ ...ready, state: "none", hasHtml: false }],
    });
    await render();
    expect((button("Build") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => button("Install")!.click());
    expect(invoke).toHaveBeenCalledWith("code_graph_install");
  });

  it("builds, saves settings and removes after confirming", async () => {
    answer();
    await render();
    await act(async () => button("Update")!.click());
    expect(invoke).toHaveBeenCalledWith("code_graph_build", {
      root: ROOT,
      rebuild: false,
    });
    await act(async () => button("Rebuild")!.click());
    expect(invoke).toHaveBeenCalledWith("code_graph_build", {
      root: ROOT,
      rebuild: true,
    });
    await act(async () => button("1 saat")!.click());
    expect(invoke).toHaveBeenCalledWith("code_graph_save_settings", {
      settings: { enabled: true, autoRefreshMinutes: 60 },
    });
    await act(async () => button("Remove")!.click());
    expect(ask).toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith("code_graph_remove", { root: ROOT });
  });

  it("opens the sandboxed graph viewer", async () => {
    answer();
    await render();
    await act(async () => button("Open Graph")!.click());
    const frame = document.body.querySelector("iframe");
    expect(frame?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame?.getAttribute("src")).toContain(
      `irgatartifact://localhost/code-graph-${"a".repeat(64)}`,
    );
  });
});

describe("labels and header action", () => {
  it("explains the environment", () => {
    expect(codeGraphEnvLine(null)).toBe("Checking…");
    expect(codeGraphEnvLine(env({ installed: false, uvPath: null }))).toContain(
      "uv is missing",
    );
    expect(codeGraphEnvLine(env({ installing: true }))).toContain("Installing");
    expect(codeGraphEnvLine(env({ mcpPath: null }))).toContain("Reinstall");
  });

  it("opens, builds, installs or waits", () => {
    expect(codeGraphHeaderAction(ready, env())).toBe("view");
    expect(codeGraphHeaderAction({ ...ready, hasHtml: false }, env())).toBe(
      "build",
    );
    expect(codeGraphHeaderAction(undefined, env({ installed: false }))).toBe(
      "install",
    );
    expect(codeGraphHeaderAction({ ...ready, state: "building" }, env())).toBe(
      "wait",
    );
  });
});
