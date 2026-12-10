// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  AppDiagnostics,
  DataBackup,
  DataBackupRun,
} from "../model/diagnostics";
import {
  resetMemoryBearCache,
  type MemoryBearSettings,
} from "../../irgats/model/memoryBear";
import type { SystemHealth } from "../model/systemHealth";
import { DiagnosticsSettings } from "./DiagnosticsSettings";

const invoke = vi.fn();
const copyText = vi.fn(async (_text: string) => {});
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}));
vi.mock("../../../platform/tauri/clipboard", () => ({
  copyText: (text: string) => copyText(text),
}));

const diagnostics = (harnessChildren: number): AppDiagnostics => ({
  generatedAt: 1_765_000_000_000,
  version: "0.5.3",
  platform: "macos aarch64",
  processes: { harnessChildren, ptys: 1, keptSessions: 0 },
  localEngine: {
    enabled: true,
    state: "running",
    port: 52100,
    pid: 42,
    error: null,
  },
  database: {
    sizeBytes: 3 * 1024 * 1024,
    walBytes: 512,
    lastSnapshotAt: null,
    snapshots: 0,
  },
  remote: { machines: 1, sshTunnels: 0 },
  webAccess: { running: false, port: 7420, streams: 0 },
  phoneLink: {
    enabled: true,
    running: true,
    listening: false,
    devices: 2,
    relay: { registered: true, connected: false },
    error: "relay refused [REDACTED]",
  },
  report: `Irgatos diagnostics\n  Agent processes: ${harnessChildren}\n`,
});

const backup = (createdAtMs: number): DataBackup => ({
  name: String(createdAtMs),
  path: `/data/backups/${createdAtMs}`,
  createdAtMs,
  bytes: 2048,
  files: 3,
});

/** Diagnostics answers come from `diagnosticsQueue`; backups from `backups`. */
let diagnosticsQueue: (() => Promise<unknown>)[];
let backups: DataBackup[];
let lastRun: DataBackupRun | null;
let health: SystemHealth;
let healthError: string;
let bear: MemoryBearSettings;
let sessions: unknown[];
let stored: Record<string, { blocks: unknown[] }>;
const diagnosticsCalls = () =>
  invoke.mock.calls.filter(([command]) => command === "app_diagnostics").length;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  invoke.mockReset();
  diagnosticsQueue = [];
  backups = [];
  lastRun = null;
  resetMemoryBearCache();
  healthError = "";
  sessions = [];
  stored = {};
  health = {
    rssBytes: 412 * 1024 * 1024,
    duty: {
      active: true,
      lastTickMs: Date.now() - 10_000,
      appNapDisabled: true,
    },
    lastRecall: null,
  };
  bear = {
    enabled: false,
    endpoint: "",
    hasKey: false,
    autoRecall: false,
    autoIngest: false,
    recallStrategy: "express",
    enableRerank: false,
  };
  invoke.mockImplementation(async (command: string, args?: unknown) => {
    if (command === "list_data_backups") return { backups, lastRun };
    if (command === "system_health") {
      if (healthError) throw new Error(healthError);
      return health;
    }
    if (command === "memory_bear_settings") return bear;
    if (command === "session_list_recent") return sessions;
    if (command === "session_get")
      return stored[(args as { sessionId: string }).sessionId] ?? null;
    if (command === "create_data_backup") {
      backups = [backup(1_765_000_100_000), ...backups];
      lastRun = { atMs: backups[0].createdAtMs, error: null, skipped: 2 };
      return backups[0];
    }
    return diagnosticsQueue.shift()!();
  });
  copyText.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const button = (label: string) =>
  [...container.querySelectorAll("button")].find((entry) =>
    entry.textContent?.includes(label),
  )!;
const row = (label: string) =>
  [...container.querySelectorAll("dt")].find(
    (entry) => entry.textContent === label,
  )?.nextElementSibling?.textContent;

it("shows the health check, refreshes it and copies the scrubbed report", async () => {
  diagnosticsQueue.push(async () => diagnostics(2));
  await act(async () => {
    root.render(createElement(DiagnosticsSettings));
  });
  expect(invoke).toHaveBeenCalledWith("app_diagnostics");
  expect(row("Agent processes")).toBe("2");
  expect(row("irgat.db")).toBe("3.0 MB");
  expect(row("Write-ahead log")).toBe("512 B");
  expect(row("Last snapshot")).toBe("None");
  expect(row("Paired phones")).toBe("2");
  expect(row("Relay")).toBe("Registered, not connected");
  expect(row("Error")).toBe("relay refused [REDACTED]");

  diagnosticsQueue.push(async () => diagnostics(5));
  await act(async () => {
    button("Refresh").click();
  });
  expect(diagnosticsCalls()).toBe(2);
  expect(row("Agent processes")).toBe("5");

  await act(async () => {
    button("Copy Diagnostics Report").click();
  });
  expect(copyText).toHaveBeenCalledWith(
    "Irgatos diagnostics\n  Agent processes: 5\n",
  );
  expect(button("Copied")).toBeTruthy();
});

it("reports a failed read", async () => {
  diagnosticsQueue.push(async () => {
    throw new Error("Diagnostics unavailable");
  });
  await act(async () => {
    root.render(createElement(DiagnosticsSettings));
  });
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Diagnostics unavailable",
  );
  expect(button("Copy Diagnostics Report").disabled).toBe(true);
});

it("shows the data backups and takes one on demand", async () => {
  diagnosticsQueue.push(async () => diagnostics(1));
  backups = [backup(1_765_000_000_000)];
  await act(async () => {
    root.render(createElement(DiagnosticsSettings));
  });
  expect(row("Backups kept")).toBe("1");
  expect(row("Size of last backup")).toBe("2.0 KB");
  expect(row("Folder")).toBe("/data/backups");

  await act(async () => {
    button("Back Up Now").click();
  });
  expect(invoke).toHaveBeenCalledWith("create_data_backup");
  expect(row("Backups kept")).toBe("2");
  expect(row("Left out of last backup")).toBe("2 files");
});

it("reports a failed backup", async () => {
  diagnosticsQueue.push(async () => diagnostics(1));
  await act(async () => {
    root.render(createElement(DiagnosticsSettings));
  });
  invoke.mockImplementationOnce(async () => {
    lastRun = { atMs: 5, error: "not enough free space", skipped: 0 };
    throw new Error("not enough free space for a backup");
  });
  await act(async () => {
    button("Back Up Now").click();
  });
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "not enough free space for a backup",
  );
  expect(row("Backups kept")).toBe("0");
  expect(row("Last attempt failed")).toContain(": not enough free space");
});

const healthRow = (label: string) =>
  [...container.querySelectorAll("li[data-tone]")].find((entry) =>
    entry.textContent?.startsWith(label),
  ) as HTMLElement | undefined;

it("shows the system health card at the top", async () => {
  diagnosticsQueue.push(async () => diagnostics(2));
  backups = [backup(Date.now() - 3_600_000)];
  bear = { ...bear, enabled: true, hasKey: true };
  health = {
    ...health,
    lastRecall: { atMs: Date.now(), latencyMs: null, error: "timed out" },
  };
  await act(async () => {
    root.render(createElement(DiagnosticsSettings));
  });
  expect(container.querySelector("section")?.getAttribute("aria-label")).toBe(
    "System health",
  );
  expect(healthRow("Sessions & memory")?.textContent).toContain(
    "2 agents · 1 terminal · 412 MB",
  );
  expect(healthRow("MemoryBear")?.dataset.tone).toBe("error");
  expect(healthRow("MemoryBear")?.textContent).toContain("timed out");
  expect(healthRow("Data backups")?.textContent).toContain(
    "Last 1 h ago · 1 kept",
  );
  expect(healthRow("24/7 engine")?.textContent).toContain(
    "Engine running · heartbeat 10s ago",
  );
  expect(container.textContent).toContain("Needs attention");
});

it("says a failed health read on the card instead of All good", async () => {
  healthError = "bridge down";
  diagnosticsQueue.push(async () => diagnostics(1));
  await act(async () => {
    root.render(createElement(DiagnosticsSettings));
  });
  expect(healthRow("24/7 engine")?.dataset.tone).toBe("error");
  expect(healthRow("24/7 engine")?.textContent).toContain(
    "Couldn't read: bridge down",
  );
  expect(container.textContent).toContain("Needs attention");
  expect(
    invoke.mock.calls.filter(([command]) => command === "list_data_backups"),
  ).toHaveLength(1);
});

it("shows token usage right below the system health card", async () => {
  diagnosticsQueue.push(async () => diagnostics(1));
  sessions = [
    {
      id: "s1",
      cwd: "/code/alpha",
      harness: "claude",
      model: "opus",
      runtimeMode: "default",
      title: "Fix login",
      createdAt: 1,
      updatedAt: 2,
    },
  ];
  stored = {
    s1: {
      blocks: [
        {
          role: "user",
          turnMetrics: { inputTokens: 1_500, outputTokens: 500 },
        },
      ],
    },
  };
  await act(async () => {
    root.render(createElement(DiagnosticsSettings));
  });
  const labels = [...container.querySelectorAll("section[aria-label]")].map(
    (section) => section.getAttribute("aria-label"),
  );
  expect(labels.slice(0, 2)).toEqual(["System health", "Token usage"]);
  expect(container.textContent).toContain("Fix login");
  expect(
    container.querySelector('[data-testid="token-total"]')?.textContent,
  ).toBe("2.0K");
});
