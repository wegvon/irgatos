import { useState, useSyncExternalStore } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  Check,
  CircleAlert,
  ExternalLink,
  GitBranch,
  GitMerge,
  GitPullRequest,
  LoaderCircle,
  Play,
  Plus,
  X,
} from "../../../shared/ui/icons";
import { projectName } from "../../../shared/lib/paths";
import { parseRemotePath } from "../../connections/model/remoteProjects";
import { HARNESS_TITLE } from "../../sessions/model/session";
import { FLEET_CARD } from "../../fleet/ui/cardStyles";
import {
  cancelPipelineRun,
  getRegisteredPipelineHost,
  mergePipelinePr,
  runCodePipeline,
} from "../model/pipelineRunner";
import { formatScoreProgression } from "../model/pipelinePrompts";
import {
  loadCodePipelineSettings,
  subscribeCodePipelineSettings,
  type PipelineMergeMethod,
} from "../model/pipelineSettings";
import {
  isPipelineActive,
  loadPipelineRuns,
  removePipelineRun,
  subscribePipelineRuns,
  type PipelineRun,
  type PipelineStatus,
} from "../model/pipelineStore";

const STATUS_META: Record<
  PipelineStatus,
  { label: string; tone: string }
> = {
  queued: { label: "Sırada", tone: "bg-content/10 text-content/75" },
  preparing: { label: "Hazırlanıyor", tone: "bg-sky-500/15 text-sky-600 dark:text-sky-400" },
  building: { label: "Kod Yazılıyor", tone: "bg-sky-500/15 text-sky-600 dark:text-sky-400" },
  verifying: { label: "Doğrulanıyor", tone: "bg-indigo-500/15 text-indigo-600 dark:text-indigo-400" },
  reviewing: { label: "Review Ediliyor", tone: "bg-violet-500/15 text-violet-600 dark:text-violet-400" },
  patching: { label: "Yamalanıyor", tone: "bg-amber-500/15 text-amber-600 dark:text-amber-400" },
  publishing: { label: "PR Açılıyor", tone: "bg-sky-500/15 text-sky-600 dark:text-sky-400" },
  ready_to_merge: {
    label: "PR Hazır",
    tone: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
  },
  merged: { label: "Merge Edildi", tone: "bg-content/10 text-content/60" },
  needs_attention: {
    label: "İnceleme Gerek",
    tone: "bg-amber-500/20 text-amber-700 dark:text-amber-300",
  },
  failed: { label: "Başarısız", tone: "bg-red-500/15 text-red-600 dark:text-red-400" },
  cancelled: { label: "İptal", tone: "bg-content/10 text-content/50" },
};

const MERGE_LABEL: Record<PipelineMergeMethod, string> = {
  squash: "Tek Tıkla Squash & Merge",
  merge: "Tek Tıkla Merge Et",
  rebase: "Tek Tıkla Rebase & Merge",
};

type Props = {
  projects?: readonly string[];
  compact?: boolean;
  onOpenSession: (sessionId: string) => void;
  onOpenSettings?: () => void;
};

export function PipelineFleetSection({
  projects = [],
  compact = false,
  onOpenSession,
  onOpenSettings,
}: Props) {
  const runs = useSyncExternalStore(
    subscribePipelineRuns,
    loadPipelineRuns,
    loadPipelineRuns,
  );
  const settings = useSyncExternalStore(
    subscribeCodePipelineSettings,
    loadCodePipelineSettings,
    loadCodePipelineSettings,
  );
  const [composerOpen, setComposerOpen] = useState(false);
  const [selectedProject, setSelectedProject] = useState(projects[0] ?? "");
  const [taskText, setTaskText] = useState("");
  const [launchError, setLaunchError] = useState<string>();
  const [mergingIds, setMergingIds] = useState<Record<string, boolean>>({});
  const [mergeErrors, setMergeErrors] = useState<Record<string, string>>({});

  const visibleRuns = compact
    ? runs.filter(
        (r) =>
          isPipelineActive(r.status) ||
          r.status === "ready_to_merge" ||
          r.status === "needs_attention",
      )
    : runs.slice(0, 12);

  if (compact && visibleRuns.length === 0) return null;

  const readyCount = runs.filter((r) => r.status === "ready_to_merge").length;
  const activeCount = runs.filter((r) => isPipelineActive(r.status)).length;

  const handleLaunch = () => {
    const cwd = (selectedProject || projects[0] || "").trim();
    const instruction = taskText.trim();
    if (!cwd) {
      setLaunchError("Bir proje seç.");
      return;
    }
    if (!instruction) {
      setLaunchError("Görev açıklaması yaz.");
      return;
    }
    if (!getRegisteredPipelineHost()) {
      setLaunchError("Oturum motoru henüz hazır değil.");
      return;
    }
    setLaunchError(undefined);
    const title = instruction.split(/\r?\n/)[0]?.slice(0, 72) || "Code Pipeline";
    void runCodePipeline({
      title,
      instruction,
      projectCwd: cwd,
      mode: "implement",
    });
    setTaskText("");
    setComposerOpen(false);
  };

  const handleMerge = async (run: PipelineRun) => {
    setMergingIds((prev) => ({ ...prev, [run.id]: true }));
    setMergeErrors((prev) => {
      const next = { ...prev };
      delete next[run.id];
      return next;
    });
    try {
      await mergePipelinePr(run.id, settings.mergeMethod);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMergeErrors((prev) => ({ ...prev, [run.id]: msg }));
    } finally {
      setMergingIds((prev) => {
        const next = { ...prev };
        delete next[run.id];
        return next;
      });
    }
  };

  return (
    <section
      aria-label="Code Pipeline"
      data-fleet-code-pipeline
      className="flex flex-col gap-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <GitPullRequest className="size-3.5 text-accent" />
          <span className="text-[12px] font-medium text-content/80">
            Code Pipeline
          </span>
          {activeCount > 0 ? (
            <span className="rounded-full bg-sky-500/15 px-1.5 py-0.5 text-[10.5px] font-medium text-sky-600 dark:text-sky-400">
              {activeCount} çalışıyor
            </span>
          ) : null}
          {readyCount > 0 ? (
            <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10.5px] font-medium text-emerald-600 dark:text-emerald-400">
              {readyCount} merge hazır
            </span>
          ) : null}
        </div>
        {!compact ? (
          <div className="flex items-center gap-1.5">
            {onOpenSettings ? (
              <button
                type="button"
                onClick={onOpenSettings}
                className="rounded-md px-2 py-1 text-[11px] text-content/60 hover:bg-content/5 hover:text-content"
              >
                Modeller & Ayarlar
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => {
                if (!selectedProject && projects[0]) setSelectedProject(projects[0]);
                setComposerOpen((open) => !open);
              }}
              className="inline-flex items-center gap-1 rounded-md border border-stroke px-2 py-1 text-[11px] font-medium text-content/80 hover:bg-content/5"
            >
              <Plus className="size-3" />
              Yeni Görev
            </button>
          </div>
        ) : null}
      </div>

      {composerOpen ? (
        <div className="flex flex-col gap-2 rounded-xl border border-stroke bg-content/[0.02] p-3">
          {projects.length > 0 ? (
            <select
              value={selectedProject || projects[0] || ""}
              onChange={(e) => setSelectedProject(e.target.value)}
              className="rounded-lg border border-stroke bg-transparent px-2.5 py-1.5 text-[12px] text-content focus:border-accent focus:outline-none"
            >
              {projects.map((p) => (
                <option key={p} value={p}>
                  {projectName(p)} — {p}
                </option>
              ))}
            </select>
          ) : (
            <input
              type="text"
              value={selectedProject}
              onChange={(e) => setSelectedProject(e.target.value)}
              placeholder="/proje/klasoru"
              className="rounded-lg border border-stroke bg-transparent px-2.5 py-1.5 font-mono text-[12px]"
            />
          )}
          <textarea
            rows={2}
            value={taskText}
            onChange={(e) => setTaskText(e.target.value)}
            placeholder="Ne yapılsın? (Yaz → Test → Review → Patch → Otomatik PR)"
            className="w-full resize-none rounded-lg border border-stroke bg-transparent px-2.5 py-1.5 text-[12px] placeholder:text-content/35 focus:border-accent focus:outline-none"
          />
          {launchError ? (
            <p className="text-[11px] text-red-500">{launchError}</p>
          ) : null}
          <div className="flex items-center justify-between gap-2 text-[11px] text-content/50">
            <span>
              {HARNESS_TITLE[settings.builder.harness]} →{" "}
              {HARNESS_TITLE[settings.reviewer.harness]} review
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setComposerOpen(false)}
                className="rounded-md px-2 py-1 text-content/60 hover:bg-content/5"
              >
                Vazgeç
              </button>
              <button
                type="button"
                onClick={handleLaunch}
                className="inline-flex items-center gap-1 rounded-md bg-accent px-2.5 py-1 font-medium text-white hover:opacity-90"
              >
                <Play className="size-3" />
                Başlat
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {visibleRuns.length > 0 ? (
        <ul className="flex flex-col gap-2">
          {visibleRuns.map((run) => {
            const meta = STATUS_META[run.status];
            const active = isPipelineActive(run.status);
            const totalFindings = run.reviews.reduce(
              (acc, r) => acc + r.findings.length,
              0,
            );
            const scoreProgression = formatScoreProgression(run.reviews);
            const latestReview = run.reviews[run.reviews.length - 1];
            const merging = Boolean(mergingIds[run.id]);
            const mergeError = mergeErrors[run.id];

            return (
              <li key={run.id} className={FLEET_CARD}>
                <div className="flex flex-col gap-2 p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${meta.tone}`}
                        >
                          {active ? (
                            <LoaderCircle className="size-3 animate-spin" />
                          ) : run.status === "ready_to_merge" || run.status === "merged" ? (
                            <Check className="size-3" />
                          ) : run.status === "needs_attention" || run.status === "failed" ? (
                            <CircleAlert className="size-3" />
                          ) : null}
                          {meta.label}
                        </span>
                        <span className="text-[11px] text-content/50">
                          {projectName(run.projectCwd)}
                        </span>
                        {parseRemotePath(run.projectCwd) ? (
                          <span className="rounded bg-sky-500/10 px-1.5 py-0.5 text-[10px] text-sky-600 dark:text-sky-400">
                            Remote
                          </span>
                        ) : null}
                        {run.source.kind === "github_comment" ? (
                          <span className="rounded bg-content/8 px-1.5 py-0.5 text-[10px] text-content/65">
                            GitHub #{run.source.number}
                          </span>
                        ) : null}
                      </div>
                      <div className="mt-1 truncate text-[13px] font-medium text-content">
                        {run.title}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-content/55">
                        <span>
                          {HARNESS_TITLE[run.builderChoice.harness]} →{" "}
                          {HARNESS_TITLE[run.reviewerChoice.harness]}
                        </span>
                        {run.branch ? (
                          <span className="inline-flex items-center gap-0.5 font-mono text-[10.5px]">
                            <GitBranch className="size-3 opacity-60" />
                            {run.branch}
                          </span>
                        ) : null}
                        {run.reviews.length > 0 ? (
                          <span>
                            Tur {run.round}
                            {totalFindings > 0
                              ? ` · ${totalFindings} bulgu`
                              : " · temiz"}
                          </span>
                        ) : null}
                        {scoreProgression ? (
                          <span className="rounded bg-emerald-500/12 px-1.5 py-0.5 font-medium text-emerald-700 dark:text-emerald-300">
                            {scoreProgression}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    {!active ? (
                      <button
                        type="button"
                        aria-label="Kaldır"
                        onClick={() => removePipelineRun(run.id)}
                        className="rounded p-1 text-content/35 hover:bg-content/10 hover:text-content/75"
                      >
                        <X className="size-3.5" />
                      </button>
                    ) : null}
                  </div>

                  {run.statusDetail || latestReview?.summary ? (
                    <p className="line-clamp-2 text-[11.5px] text-content/65">
                      {run.statusDetail || latestReview?.summary}
                    </p>
                  ) : null}

                  {mergeError ? (
                    <p className="text-[11.5px] text-red-500">
                      Merge hatası: {mergeError}
                    </p>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    {run.status === "ready_to_merge" && run.pr ? (
                      <button
                        type="button"
                        disabled={merging}
                        onClick={() => void handleMerge(run)}
                        className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-2.5 py-1 text-[11.5px] font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                      >
                        {merging ? (
                          <LoaderCircle className="size-3.5 animate-spin" />
                        ) : (
                          <GitMerge className="size-3.5" />
                        )}
                        {MERGE_LABEL[settings.mergeMethod]}
                      </button>
                    ) : null}

                    {run.pr?.url ? (
                      <button
                        type="button"
                        onClick={() => void openUrl(run.pr!.url)}
                        className="inline-flex items-center gap-1 rounded-md border border-stroke px-2 py-1 text-[11.5px] text-content/80 hover:bg-content/5"
                      >
                        <ExternalLink className="size-3" />
                        PR #{run.pr.number || ""}
                      </button>
                    ) : null}

                    {run.builderSessionId ? (
                      <button
                        type="button"
                        onClick={() => onOpenSession(run.builderSessionId!)}
                        className="rounded-md border border-stroke px-2 py-1 text-[11.5px] text-content/75 hover:bg-content/5"
                      >
                        Yazıcı Sohbeti
                      </button>
                    ) : null}

                    {run.reviewerSessionId ? (
                      <button
                        type="button"
                        onClick={() => onOpenSession(run.reviewerSessionId!)}
                        className="rounded-md border border-stroke px-2 py-1 text-[11.5px] text-content/75 hover:bg-content/5"
                      >
                        Review Detayı
                      </button>
                    ) : null}

                    {active ? (
                      <button
                        type="button"
                        onClick={() => cancelPipelineRun(run.id)}
                        className="ml-auto rounded-md border border-stroke px-2 py-1 text-[11px] text-content/65 hover:bg-red-500/10 hover:text-red-500"
                      >
                        Durdur
                      </button>
                    ) : null}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
