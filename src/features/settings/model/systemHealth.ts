import { invoke } from "@tauri-apps/api/core";
import type { DutyStatus } from "../../../platform/tauri/duty";
import type { MemoryBearSettings } from "../../irgats/model/memoryBear";
import type { AppDiagnostics, DataBackupOverview } from "./diagnostics";

/** `system_health` in `src-tauri/src/system_health.rs`. */
export type SystemHealth = {
  rssBytes: number | null;
  duty: DutyStatus;
  lastRecall: {
    atMs: number;
    latencyMs: number | null;
    error: string | null;
  } | null;
};

export const loadSystemHealth = () => invoke<SystemHealth>("system_health");

export type HealthTone = "ok" | "warn" | "error" | "off";

export type HealthRow = { label: string; tone: HealthTone; text: string };

/** Everything the card reads; any part may be missing while it loads or fails. */
export type HealthInputs = {
  diagnostics: AppDiagnostics | null;
  health: SystemHealth | null;
  memoryBear: MemoryBearSettings | null;
  backups: DataBackupOverview | null;
  /** Why a read failed, so its row says so instead of "Checking…" forever. */
  errors: { health?: string; memoryBear?: string; backups?: string };
  now: number;
};

const CHECKING = "Checking…";
const failed = (label: string, error: string): HealthRow => ({
  label,
  tone: "error",
  text: `Couldn't read: ${error}`,
});

const MB = 1024 * 1024;
// The duty heartbeat ticks every 30 s; three missed ticks means it is stuck.
const HEARTBEAT_LATE_MS = 90_000;
const BACKUP_STALE_MS = 2 * 24 * 60 * 60 * 1000;
// shortcut: a fixed 2 GB line, tune once real-world usage is known.
const MEMORY_HIGH_BYTES = 2048 * MB;

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? "" : "s"}`;

export function ago(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

function sessions({ diagnostics, health }: HealthInputs): HealthRow {
  const label = "Sessions & memory";
  if (!diagnostics) return { label, tone: "off", text: CHECKING };
  const { harnessChildren, ptys } = diagnostics.processes;
  const parts = [plural(harnessChildren, "agent"), plural(ptys, "terminal")];
  const rss = health?.rssBytes ?? null;
  if (rss != null) parts.push(`${Math.round(rss / MB)} MB`);
  const high = rss != null && rss > MEMORY_HIGH_BYTES;
  return { label, tone: high ? "warn" : "ok", text: parts.join(" · ") };
}

function memoryBear({
  memoryBear: bear,
  health,
  errors,
  now,
}: HealthInputs): HealthRow {
  const label = "MemoryBear";
  if (errors.memoryBear) return failed(label, errors.memoryBear);
  if (!bear) return { label, tone: "off", text: CHECKING };
  if (!bear.enabled) return { label, tone: "off", text: "Off" };
  if (!bear.hasKey) return { label, tone: "warn", text: "On, but no API key" };
  if (errors.health) return failed(label, errors.health);
  const recall = health?.lastRecall;
  if (!recall) return { label, tone: "ok", text: "On · no recall yet" };
  if (recall.error) {
    return {
      label,
      tone: "error",
      text: `Last recall failed: ${recall.error}`,
    };
  }
  return {
    label,
    tone: "ok",
    text: `On · last recall ${recall.latencyMs ?? "?"} ms, ${ago(now - recall.atMs)}`,
  };
}

function backups({ backups: overview, errors, now }: HealthInputs): HealthRow {
  const label = "Data backups";
  if (errors.backups) return failed(label, errors.backups);
  if (!overview) return { label, tone: "off", text: CHECKING };
  if (overview.lastRun?.error) {
    return {
      label,
      tone: "error",
      text: `Last backup failed: ${overview.lastRun.error}`,
    };
  }
  const latest = overview.backups[0];
  if (!latest) return { label, tone: "warn", text: "No backup yet" };
  const age = now - latest.createdAtMs;
  return {
    label,
    tone: age > BACKUP_STALE_MS ? "warn" : "ok",
    text: `Last ${ago(age)} · ${overview.backups.length} kept`,
  };
}

function engine({ diagnostics, health, errors, now }: HealthInputs): HealthRow {
  const label = "24/7 engine";
  if (errors.health) return failed(label, errors.health);
  const duty = health?.duty;
  if (!diagnostics || !duty) return { label, tone: "off", text: CHECKING };
  const local = diagnostics.localEngine;
  const engineText = !local.enabled
    ? "Engine off"
    : local.error
      ? `Engine ${local.state}: ${local.error}`
      : `Engine ${local.state}`;
  const engineTone: HealthTone =
    local.enabled && (local.error || local.state === "failed") ? "error" : "ok";
  if (!duty.active || duty.lastTickMs === 0) {
    return { label, tone: "error", text: `${engineText} · heartbeat stopped` };
  }
  const since = now - duty.lastTickMs;
  const late = since > HEARTBEAT_LATE_MS;
  return {
    label,
    tone: engineTone === "error" ? "error" : late ? "warn" : "ok",
    text: `${engineText} · heartbeat ${late ? "late, " : ""}${ago(since)}`,
  };
}

export const healthRows = (inputs: HealthInputs): HealthRow[] => [
  sessions(inputs),
  memoryBear(inputs),
  backups(inputs),
  engine(inputs),
];

const RANK: Record<HealthTone, number> = { off: 0, ok: 1, warn: 2, error: 3 };

/**
 * The worst tone among the rows. "off" (neutral) while any row is still
 * checking and nothing is wrong yet, so the card never says "All good"
 * before it knows.
 */
export function overallTone(rows: HealthRow[]): HealthTone {
  const worst = rows.reduce<HealthTone>(
    (acc, row) => (RANK[row.tone] > RANK[acc] ? row.tone : acc),
    "off",
  );
  const pending = rows.some((row) => row.text === CHECKING);
  return worst === "ok" && pending ? "off" : worst;
}
