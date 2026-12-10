import { useEffect, useState } from "react";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import { RefreshCw } from "../../../shared/ui/icons";
import {
  loadMemoryBearSettings,
  type MemoryBearSettings,
} from "../../irgats/model/memoryBear";
import {
  listDataBackups,
  type AppDiagnostics,
  type DataBackupOverview,
} from "../model/diagnostics";
import {
  healthRows,
  loadSystemHealth,
  overallTone,
  type HealthTone,
  type SystemHealth,
} from "../model/systemHealth";

const DOT: Record<HealthTone, string> = {
  ok: "bg-emerald-400",
  warn: "bg-amber-400",
  error: "bg-red-400",
  off: "bg-content/25",
};

const SUMMARY: Record<HealthTone, string> = {
  ok: "All good",
  off: "All good",
  warn: "Worth a look",
  error: "Needs attention",
};

type Extras = {
  health: SystemHealth | null;
  memoryBear: MemoryBearSettings | null;
  backups: DataBackupOverview | null;
};

const settled = <T,>(result: PromiseSettledResult<T>) =>
  result.status === "fulfilled" ? result.value : null;

/** One glance at Irgatos's health; reloads whenever the diagnostics do. */
export function SystemHealthCard({
  diagnostics,
  loading,
  onRefresh,
}: {
  diagnostics: AppDiagnostics | null;
  loading: boolean;
  onRefresh: () => void;
}) {
  const [extras, setExtras] = useState<Extras | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let live = true;
    void Promise.allSettled([
      loadSystemHealth(),
      loadMemoryBearSettings(),
      listDataBackups(),
    ]).then(([health, memoryBear, backups]) => {
      if (!live) return;
      setNow(Date.now());
      setExtras({
        health: settled(health),
        memoryBear: settled(memoryBear),
        backups: settled(backups),
      });
    });
    return () => {
      live = false;
    };
  }, [diagnostics]);

  const rows = healthRows({
    diagnostics,
    health: extras?.health ?? null,
    memoryBear: extras?.memoryBear ?? null,
    backups: extras?.backups ?? null,
    now,
  });
  const overall = overallTone(rows);

  return (
    <section aria-label="System health" className="pb-6">
      <div className="flex items-center gap-2 pb-2">
        <h2 className="text-[13px] font-semibold text-content">
          System health
        </h2>
        <span className={`size-2 rounded-full ${DOT[overall]}`} aria-hidden />
        <span className="flex-1 text-[12px] text-content/55">
          {SUMMARY[overall]}
        </span>
        <SecondaryButton onClick={onRefresh} disabled={loading}>
          <RefreshCw className="size-3.5" />
          {loading ? "Refreshing…" : "Refresh"}
        </SecondaryButton>
      </div>
      <ul className="overflow-hidden rounded-xl border border-content/10 bg-content/3">
        {rows.map((row) => (
          <li
            key={row.label}
            data-tone={row.tone}
            className="flex items-center gap-3 border-b border-content/5 px-4 py-2.5 text-[12.5px] last:border-b-0"
          >
            <span
              className={`size-2 shrink-0 rounded-full ${DOT[row.tone]}`}
              aria-hidden
            />
            <span className="w-36 shrink-0 text-content/55">{row.label}</span>
            <span
              className="min-w-0 flex-1 truncate text-right text-content tabular-nums"
              title={row.text}
            >
              {row.text}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
