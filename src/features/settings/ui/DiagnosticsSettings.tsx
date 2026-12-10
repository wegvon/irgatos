import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { copyText } from "../../../platform/tauri/clipboard";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import { Copy } from "../../../shared/ui/icons";
import {
  createDataBackup,
  formatBytes,
  listDataBackups,
  loadAppDiagnostics,
  relayLabel,
  type AppDiagnostics,
  type DataBackupOverview,
} from "../model/diagnostics";
import { SystemHealthCard } from "./SystemHealthCard";
import { TokenUsageCard } from "./TokenUsageCard";

const yes = (on: boolean) => (on ? "Yes" : "No");
const when = (at: number | null) =>
  at == null ? "None" : new Date(at).toLocaleString();

function Card({ title, rows }: { title: string; rows: [string, ReactNode][] }) {
  return (
    <section className="pt-6 first:pt-0">
      <h2 className="pb-2 text-[13px] font-semibold text-content">{title}</h2>
      <dl className="overflow-hidden rounded-xl border border-content/10 bg-content/3">
        {rows.map(([label, value]) => (
          <div
            key={label}
            className="flex items-baseline gap-6 border-b border-content/5 px-4 py-2.5 text-[12.5px] last:border-b-0"
          >
            <dt className="min-w-0 flex-1 text-content/55">{label}</dt>
            <dd className="min-w-0 text-right text-content tabular-nums">
              {value}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

const message = (caught: unknown) =>
  caught instanceof Error ? caught.message : String(caught);

/** The daily rolling copies of this Mac's Irgatos data, and a way to take one now. */
function DataBackups({
  overview,
  listError,
  reload,
}: {
  overview: DataBackupOverview | null;
  listError: string;
  reload: () => Promise<void>;
}) {
  const [createError, setCreateError] = useState("");
  const [busy, setBusy] = useState(false);

  const backUp = () => {
    setBusy(true);
    setCreateError("");
    void createDataBackup()
      .catch((caught: unknown) => setCreateError(message(caught)))
      // Reload either way: a failed attempt is recorded with its reason.
      .then(reload)
      .finally(() => setBusy(false));
  };
  const error = createError || listError;

  const latest = overview?.backups[0];
  const lastRun = overview?.lastRun;
  const extra: [string, ReactNode][] = [];
  if (lastRun?.error) {
    extra.push([
      "Last attempt failed",
      `${when(lastRun.atMs)}: ${lastRun.error}`,
    ]);
  }
  if (lastRun && !lastRun.error && lastRun.skipped > 0) {
    extra.push(["Left out of last backup", `${lastRun.skipped} files`]);
  }
  return (
    <div className="pt-6">
      <Card
        title="Data backups"
        rows={[
          ["Last backup", when(latest?.createdAtMs ?? null)],
          ["Size of last backup", formatBytes(latest?.bytes ?? null)],
          ["Backups kept", overview?.backups.length ?? "…"],
          [
            "Folder",
            latest ? latest.path.replace(/[\\/][^\\/]+$/, "") : "None",
          ],
          ...extra,
        ]}
      />
      <div className="flex flex-wrap items-center gap-2 pt-3">
        <SecondaryButton onClick={backUp} disabled={busy}>
          {busy ? "Backing Up…" : "Back Up Now"}
        </SecondaryButton>
        <span className="text-[12px] text-content/40">
          Taken daily; the newest 10 are kept.
        </span>
      </div>
      {error ? (
        <p role="alert" className="pt-2 text-[12px] text-red-400">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** A read-only health check of this Mac's processes, stores and links. */
export function DiagnosticsSettings() {
  const [diagnostics, setDiagnostics] = useState<AppDiagnostics | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState(false);
  const [backups, setBackups] = useState<DataBackupOverview | null>(null);
  const [backupsError, setBackupsError] = useState("");
  const request = useRef(0);

  const loadBackups = useCallback(
    () =>
      listDataBackups().then(
        (next) => {
          setBackups(next);
          setBackupsError("");
        },
        (caught: unknown) => setBackupsError(message(caught)),
      ),
    [],
  );

  const refresh = useCallback(() => {
    request.current += 1;
    const current = request.current;
    setLoading(true);
    setCopied(false);
    void loadBackups();
    void loadAppDiagnostics()
      .then((next) => {
        if (current !== request.current) return;
        setDiagnostics(next);
        setError("");
      })
      .catch((caught: unknown) => {
        if (current !== request.current) return;
        setError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => {
        if (current === request.current) setLoading(false);
      });
  }, [loadBackups]);

  useEffect(() => {
    refresh();
    return () => {
      request.current += 1;
    };
  }, [refresh]);

  const copy = () => {
    if (!diagnostics) return;
    void copyText(diagnostics.report).then(
      () => setCopied(true),
      (caught: unknown) =>
        setError(caught instanceof Error ? caught.message : String(caught)),
    );
  };

  return (
    <div>
      <SystemHealthCard
        diagnostics={diagnostics}
        backups={backups}
        backupsError={backupsError}
        loading={loading}
        onRefresh={refresh}
      />
      {/* Reads once per finished diagnostics load, even a failed one. */}
      <TokenUsageCard
        refreshKey={loading ? undefined : (diagnostics ?? error)}
      />
      <div className="flex flex-wrap items-center gap-2 pb-5">
        <SecondaryButton onClick={copy} disabled={!diagnostics}>
          <Copy className="size-3.5" />
          {copied ? "Copied" : "Copy Diagnostics Report"}
        </SecondaryButton>
        {diagnostics ? (
          <span className="text-[12px] text-content/40">
            Irgatos {diagnostics.version} · {when(diagnostics.generatedAt)}
          </span>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="pb-4 text-[12px] text-red-400">
          {error}
        </p>
      ) : null}
      {diagnostics ? (
        <>
          <Card
            title="Processes"
            rows={[
              ["Agent processes", diagnostics.processes.harnessChildren],
              ["Terminals", diagnostics.processes.ptys],
              [
                "Kept sessions awaiting takeover",
                diagnostics.processes.keptSessions,
              ],
            ]}
          />
          <Card
            title="Local engine"
            rows={[
              ["Enabled", yes(diagnostics.localEngine.enabled)],
              ["State", diagnostics.localEngine.state],
              ["Port", diagnostics.localEngine.port ?? "None"],
              ["PID", diagnostics.localEngine.pid ?? "None"],
              ...(diagnostics.localEngine.error
                ? ([["Error", diagnostics.localEngine.error]] as [
                    string,
                    ReactNode,
                  ][])
                : []),
            ]}
          />
          <Card
            title="Session database"
            rows={[
              ["irgat.db", formatBytes(diagnostics.database.sizeBytes)],
              ["Write-ahead log", formatBytes(diagnostics.database.walBytes)],
              ["Last snapshot", when(diagnostics.database.lastSnapshotAt)],
              ["Snapshots kept", diagnostics.database.snapshots],
            ]}
          />
          <Card
            title="Remote"
            rows={[
              ["Paired machines", diagnostics.remote.machines],
              ["SSH tunnels", diagnostics.remote.sshTunnels],
            ]}
          />
          <Card
            title="Browser access"
            rows={[
              ["Running", yes(diagnostics.webAccess.running)],
              ["Port", diagnostics.webAccess.port],
              ["Event streams", diagnostics.webAccess.streams],
            ]}
          />
          <Card
            title="Phone link"
            rows={[
              ["Enabled", yes(diagnostics.phoneLink.enabled)],
              ["Running", yes(diagnostics.phoneLink.running)],
              ["Phone listening", yes(diagnostics.phoneLink.listening)],
              [
                "Paired phones",
                diagnostics.phoneLink.devices ?? "Unknown while off",
              ],
              ["Relay", relayLabel(diagnostics.phoneLink.relay)],
              ...(diagnostics.phoneLink.error
                ? ([["Error", diagnostics.phoneLink.error]] as [
                    string,
                    ReactNode,
                  ][])
                : []),
            ]}
          />
        </>
      ) : null}
      <DataBackups
        overview={backups}
        listError={backupsError}
        reload={loadBackups}
      />
    </div>
  );
}
