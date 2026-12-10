import { expect, it } from "vitest";
import type { MemoryBearSettings } from "../../irgats/model/memoryBear";
import type { AppDiagnostics } from "./diagnostics";
import { healthRows, overallTone, type HealthInputs } from "./systemHealth";

const NOW = 1_765_000_000_000;

const inputs = (over: Partial<HealthInputs> = {}): HealthInputs => ({
  diagnostics: {
    processes: { harnessChildren: 1, ptys: 0, keptSessions: 0 },
    localEngine: {
      enabled: true,
      state: "running",
      port: 1,
      pid: 2,
      error: null,
    },
  } as AppDiagnostics,
  health: {
    rssBytes: 300 * 1024 * 1024,
    duty: { active: true, lastTickMs: NOW - 5_000, appNapDisabled: true },
    lastRecall: { atMs: NOW - 60_000, latencyMs: 240, error: null },
  },
  memoryBear: { enabled: true, hasKey: true } as MemoryBearSettings,
  backups: {
    backups: [
      {
        name: "a",
        path: "/b/a",
        createdAtMs: NOW - 7_200_000,
        bytes: 1,
        files: 1,
      },
    ],
    lastRun: null,
  },
  errors: {},
  now: NOW,
  ...over,
});

const tones = (over?: Partial<HealthInputs>) =>
  healthRows(inputs(over)).map((row) => row.tone);

it("reads healthy when everything runs", () => {
  const rows = healthRows(inputs());
  expect(rows.map((row) => row.text)).toEqual([
    "1 agent · 0 terminals · 300 MB",
    "On · last recall 240 ms, 1 min ago",
    "Last 2 h ago · 1 kept",
    "Engine running · heartbeat 5s ago",
  ]);
  expect(overallTone(rows)).toBe("ok");
});

it("shows MemoryBear as off without raising the alarm", () => {
  const off = { enabled: false, hasKey: false } as MemoryBearSettings;
  const rows = healthRows(inputs({ memoryBear: off }));
  expect(rows[1]).toMatchObject({ tone: "off", text: "Off" });
  expect(overallTone(rows)).toBe("ok");
});

it("never claims Off or All good before it knows", () => {
  const rows = healthRows(inputs({ memoryBear: null }));
  expect(rows[1].text).toBe("Checking…");
  expect(overallTone(rows)).toBe("off");
});

it("shows a failed read on its row instead of Checking", () => {
  const rows = healthRows(
    inputs({
      health: null,
      backups: null,
      errors: { health: "no bridge", backups: "disk gone" },
    }),
  );
  expect(rows[2]).toMatchObject({
    tone: "error",
    text: "Couldn't read: disk gone",
  });
  expect(rows[3]).toMatchObject({
    tone: "error",
    text: "Couldn't read: no bridge",
  });
  expect(overallTone(rows)).toBe("error");
});

it("flags a late heartbeat, a stopped one and a failed engine", () => {
  const late = {
    active: true,
    lastTickMs: NOW - 120_000,
    appNapDisabled: true,
  };
  expect(tones({ health: { ...inputs().health!, duty: late } })[3]).toBe(
    "warn",
  );
  const stopped = { active: false, lastTickMs: 0, appNapDisabled: false };
  expect(tones({ health: { ...inputs().health!, duty: stopped } })[3]).toBe(
    "error",
  );
  const failed = {
    ...inputs().diagnostics!,
    localEngine: {
      enabled: true,
      state: "failed",
      port: null,
      pid: null,
      error: "boom",
    },
  };
  const row = healthRows(inputs({ diagnostics: failed }))[3];
  expect(row.tone).toBe("error");
  expect(row.text).toContain("Engine failed: boom");
});

it("flags missing, stale and failed backups", () => {
  expect(tones({ backups: { backups: [], lastRun: null } })[2]).toBe("warn");
  const old = inputs().backups!.backups.map((entry) => ({
    ...entry,
    createdAtMs: NOW - 3 * 86_400_000,
  }));
  expect(tones({ backups: { backups: old, lastRun: null } })[2]).toBe("warn");
  const failed = { atMs: NOW, error: "disk full", skipped: 0 };
  const row = healthRows(
    inputs({ backups: { backups: [], lastRun: failed } }),
  )[2];
  expect(row).toMatchObject({
    tone: "error",
    text: "Last backup failed: disk full",
  });
});

it("shows Checking… before the data arrives", () => {
  const rows = healthRows({
    ...inputs(),
    diagnostics: null,
    health: null,
    backups: null,
  });
  expect(rows.filter((row) => row.text === "Checking…")).toHaveLength(3);
});
