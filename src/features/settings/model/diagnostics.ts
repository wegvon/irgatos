import { invoke } from "@tauri-apps/api/core";

/** What Settings › Diagnostics shows; counts and states only, never a credential. */
export type AppDiagnostics = {
  generatedAt: number;
  version: string;
  platform: string;
  processes: { harnessChildren: number; ptys: number; keptSessions: number };
  localEngine: {
    enabled: boolean;
    state: string;
    port: number | null;
    pid: number | null;
    error: string | null;
  };
  database: {
    sizeBytes: number | null;
    walBytes: number | null;
    lastSnapshotAt: number | null;
    snapshots: number;
  };
  remote: { machines: number; sshTunnels: number };
  webAccess: { running: boolean; port: number; streams: number };
  phoneLink: {
    enabled: boolean;
    running: boolean;
    listening: boolean;
    /** Known only while the link runs. */
    devices: number | null;
    relay: { registered: boolean; connected: boolean } | null;
    error: string | null;
  };
  /** The plain-text report, already scrubbed of saved secrets. */
  report: string;
};

export const loadAppDiagnostics = () =>
  invoke<AppDiagnostics>("app_diagnostics");

/** One rolling copy of the app's data in `<app data>/backups/`. */
export type DataBackup = {
  name: string;
  path: string;
  createdAtMs: number;
  bytes: number;
  files: number;
};

/** How the latest backup attempt went, daily or on demand. */
export type DataBackupRun = {
  atMs: number;
  error: string | null;
  skipped: number;
};

/** Backups newest first, and the latest attempt (null before the first). */
export type DataBackupOverview = {
  backups: DataBackup[];
  lastRun: DataBackupRun | null;
};

export const listDataBackups = () =>
  invoke<DataBackupOverview>("list_data_backups");

export const createDataBackup = () => invoke<DataBackup>("create_data_backup");

export function formatBytes(size: number | null): string {
  if (size == null) return "None";
  const units = ["B", "KB", "MB", "GB"];
  let value = size;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${size} B` : `${value.toFixed(1)} ${units[unit]}`;
}

export function relayLabel(relay: AppDiagnostics["phoneLink"]["relay"]) {
  if (!relay) return "Not set";
  if (relay.connected) return "Connected";
  return relay.registered ? "Registered, not connected" : "Not registered";
}
