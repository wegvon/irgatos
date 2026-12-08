// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppDiagnostics } from "../model/diagnostics";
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

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  invoke.mockReset();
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
  [...container.querySelectorAll("dt")]
    .find((entry) => entry.textContent === label)
    ?.nextElementSibling?.textContent;

it("shows the health check, refreshes it and copies the scrubbed report", async () => {
  invoke.mockResolvedValueOnce(diagnostics(2));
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

  invoke.mockResolvedValueOnce(diagnostics(5));
  await act(async () => {
    button("Refresh").click();
  });
  expect(invoke).toHaveBeenCalledTimes(2);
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
  invoke.mockRejectedValueOnce(new Error("Diagnostics unavailable"));
  await act(async () => {
    root.render(createElement(DiagnosticsSettings));
  });
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Diagnostics unavailable",
  );
  expect(button("Copy Diagnostics Report").disabled).toBe(true);
});
