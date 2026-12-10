import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  CheckCircle,
  ChevronDown,
  CircleAlert,
  GitPullRequest,
  LoaderCircle,
} from "../../../shared/ui/icons";
import {
  ExplorerMenu,
  type ExplorerMenuItem,
} from "../../files/ui/ExplorerMenu";
import { HARNESS_TITLE } from "../../sessions/model/session";
import {
  autoReviewStatus,
  clearAutoReview,
  loadProjectAutoReview,
  loadSessionAutoReview,
  resolveAutoReview,
  saveProjectAutoReview,
  saveSessionAutoReview,
  stopAutoReview,
  subscribeAutoReviewConfig,
  subscribeAutoReviewStatus,
  type AutoReviewStatus,
  type SessionAutoReviewMode,
} from "../model/autoReview";
import {
  loadCodePipelineSettings,
  subscribeCodePipelineSettings,
} from "../model/pipelineSettings";

const MENU_WIDTH = 265;

const TONE = {
  busy: "bg-sky-500/15 text-sky-400",
  ok: "bg-emerald-500/15 text-emerald-400",
  warn: "bg-amber-500/15 text-amber-400",
  bad: "bg-red-500/15 text-red-400",
};

type Config = {
  projectEnabled: boolean;
  sessionMode: SessionAutoReviewMode;
  effective: boolean;
};

function readConfig(sessionId: string, cwd: string): Config {
  const projectEnabled = loadProjectAutoReview(cwd);
  const sessionMode = loadSessionAutoReview(sessionId);
  return {
    projectEnabled,
    sessionMode,
    effective: resolveAutoReview(projectEnabled, sessionMode),
  };
}

function useAutoReviewConfig(sessionId: string, cwd: string): Config {
  const [config, setConfig] = useState(() => readConfig(sessionId, cwd));
  useEffect(() => {
    setConfig(readConfig(sessionId, cwd));
    return subscribeAutoReviewConfig(() => setConfig(readConfig(sessionId, cwd)));
  }, [cwd, sessionId]);
  return config;
}

function useAutoReviewStatus(sessionId: string): AutoReviewStatus | undefined {
  return useSyncExternalStore(
    subscribeAutoReviewStatus,
    () => autoReviewStatus(sessionId),
    () => undefined,
  );
}

function badgeForStatus(status: AutoReviewStatus): {
  label: string;
  tone: keyof typeof TONE;
  title: string;
} {
  switch (status.state) {
    case "reviewing":
      if (status.queued)
        return {
          label: "Review sırada…",
          tone: "busy",
          title: "Başka review'ler bitince başlayacak",
        };
      return {
        label:
          status.round > 1
            ? `Review tur ${status.round}…`
            : `Review (${HARNESS_TITLE[status.reviewerHarness]})…`,
        tone: "busy",
        title: `Bağımsız review çalışıyor: ${HARNESS_TITLE[status.reviewerHarness]} / ${status.reviewerModel}`,
      };
    case "patching": {
      const scorePart =
        status.dqReasons.length > 0
          ? " · DQ"
          : status.score !== undefined
            ? ` · ${status.score.toFixed(1)}/10`
            : "";
      return {
        label: `Patch ${status.round}/${status.maxRounds}${scorePart}…`,
        tone: "busy",
        title: status.summary,
      };
    }
    case "approved":
      return {
        label:
          status.score !== undefined
            ? `Reviewed · ${status.score.toFixed(1)}/10 ✓`
            : "Reviewed ✓",
        tone: "ok",
        title: `${HARNESS_TITLE[status.reviewerHarness]} onayladı: ${status.summary}`,
      };
    case "needs_attention": {
      const tag =
        status.dqReasons.length > 0
          ? "DQ"
          : status.score !== undefined
            ? `${status.score.toFixed(1)}/10`
            : undefined;
      return {
        label: tag
          ? `Review · ${tag}${status.findingsCount > 0 ? ` (${status.findingsCount} bulgu)` : ""}`
          : status.findingsCount > 0
            ? `Review · ${status.findingsCount} bulgu`
            : "Review · İnceleme gerek",
        tone: "warn",
        title: status.summary,
      };
    }
    case "error":
      return {
        label: "Review hatası",
        tone: "bad",
        title: status.message,
      };
  }
}

export function AutoReviewBar({
  sessionId,
  cwd,
  inline = false,
}: {
  sessionId: string;
  cwd: string;
  /** Omit outer row padding when rendered beside CompletionGateBar. */
  inline?: boolean;
}) {
  const config = useAutoReviewConfig(sessionId, cwd);
  const status = useAutoReviewStatus(sessionId);
  const settings = useSyncExternalStore(
    subscribeCodePipelineSettings,
    loadCodePipelineSettings,
    loadCodePipelineSettings,
  );
  const [open, setOpen] = useState(false);
  const [showFindings, setShowFindings] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => setShowFindings(false), [status?.state]);

  if (!settings.enabled) return null;

  const badge = status ? badgeForStatus(status) : null;
  const reviewerName = HARNESS_TITLE[settings.reviewer.harness];
  const canStop = status?.state === "reviewing" || status?.state === "patching";
  const findings =
    status?.state === "needs_attention" ? status.findings : [];
  const dqReasons =
    status?.state === "needs_attention" ? status.dqReasons : [];
  const hasDetails = findings.length > 0 || dqReasons.length > 0;

  const items: ExplorerMenuItem[] = [
    {
      kind: "item",
      id: "mode:inherit",
      label: `Proje varsayılanı (${config.projectEnabled ? "Açık" : "Kapalı"})`,
      checked: config.sessionMode === "inherit",
    },
    {
      kind: "item",
      id: "mode:on",
      label: "Bu sohbet için Açık",
      checked: config.sessionMode === "on",
    },
    {
      kind: "item",
      id: "mode:off",
      label: "Bu sohbet için Kapalı",
      checked: config.sessionMode === "off",
    },
    { kind: "sep" },
    {
      kind: "item",
      id: "project:toggle",
      label: config.projectEnabled
        ? "Bu projede varsayılanı kapat"
        : "Bu projede varsayılanı aç",
      description: `Denetçi: ${reviewerName}`,
    },
  ];

  const close = (restoreFocus = true) => {
    setOpen(false);
    if (restoreFocus) trigger.current?.focus();
  };

  return (
    <div
      data-auto-review-bar
      className={
        inline
          ? "inline-flex flex-wrap items-center gap-1.5 text-[11px]"
          : "flex flex-wrap items-center gap-1.5 px-3 pb-1.5 text-[11px]"
      }
    >
      <button
        ref={trigger}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        title={
          config.effective
            ? `Kod değişince ${reviewerName} bağımsız review + otomatik patch yapar (soru-cevaplarda 0 token)`
            : "Auto Review kapalı — açmak için tıkla"
        }
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex h-5 max-w-[230px] items-center gap-1.5 rounded-full border px-2 leading-4 transition-colors ${
          config.effective
            ? "border-emerald-500/40 bg-emerald-500/15 font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
            : "border-content/10 bg-transparent text-content/40 hover:border-content/20 hover:bg-content/5 hover:text-content/70"
        }`}
      >
        <span
          aria-hidden="true"
          className={`size-1.5 shrink-0 rounded-full ${
            config.effective
              ? "bg-emerald-500 shadow-[0_0_6px_rgba(16,185,129,0.75)]"
              : "bg-content/25"
          }`}
        />
        <GitPullRequest className="size-3 shrink-0" strokeWidth={1.75} />
        <span className="min-w-0 truncate">
          {config.effective ? `Auto Review · ${reviewerName}` : "Auto Review off"}
        </span>
        <ChevronDown className="size-2.5 shrink-0 opacity-60" strokeWidth={2} />
      </button>

      {badge ? (
        <span
          role="status"
          title={badge.title}
          className={`inline-flex h-5 items-center gap-1 rounded-full px-2 font-medium ${TONE[badge.tone]}`}
        >
          {badge.tone === "busy" ? (
            <LoaderCircle className="size-3 animate-spin" strokeWidth={1.75} />
          ) : badge.tone === "ok" ? (
            <CheckCircle className="size-3" strokeWidth={1.75} />
          ) : (
            <CircleAlert className="size-3" strokeWidth={1.75} />
          )}
          {badge.label}
        </span>
      ) : null}

      {hasDetails ? (
        <button
          type="button"
          onClick={() => setShowFindings((v) => !v)}
          className="rounded px-1.5 py-0.5 text-[11px] text-content/60 hover:bg-content/5 hover:text-content"
        >
          {showFindings ? "Gizle" : "Detay"}
        </button>
      ) : null}

      {canStop ? (
        <button
          type="button"
          onClick={() => stopAutoReview(sessionId)}
          className="rounded px-1.5 py-0.5 text-[11px] text-content/55 hover:bg-red-500/10 hover:text-red-400"
        >
          Durdur
        </button>
      ) : null}

      {showFindings && hasDetails ? (
        <div className="mt-1 w-full rounded-lg border border-stroke bg-content/[0.03] p-2 text-[11.5px] text-content/80">
          <ul className="flex flex-col gap-1">
            {dqReasons.map((reason, idx) => (
              <li key={`dq-${idx}`}>
                <span className="font-medium uppercase text-red-500">[DQ]</span>{" "}
                {reason}
              </li>
            ))}
            {findings.map((f, idx) => (
              <li key={idx}>
                <span className="font-medium uppercase text-amber-500">
                  [{f.severity}]
                </span>{" "}
                {f.file ? (
                  <code className="rounded bg-content/10 px-1 text-[10.5px]">
                    {f.file}
                    {f.line ? `:${f.line}` : ""}
                  </code>
                ) : null}{" "}
                {f.issue}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {open && trigger.current ? (
        <ExplorerMenu
          anchor={trigger.current}
          width={MENU_WIDTH}
          ariaLabel="Auto Review"
          header={
            <p className="px-2 py-1.5 text-[11px] text-content/45">
              Kod değişince {reviewerName} bağımsız review + otomatik patch
              yapar. Soru-cevaplarda çalışmaz.
            </p>
          }
          items={items}
          onClose={() =>
            close(Boolean(document.activeElement?.closest('[role="menu"]')))
          }
          onPick={(id) => {
            if (id === "mode:inherit") {
              saveSessionAutoReview(sessionId, "inherit");
              if (!config.projectEnabled) clearAutoReview(sessionId);
            } else if (id === "mode:on") {
              saveSessionAutoReview(sessionId, "on");
            } else if (id === "mode:off") {
              saveSessionAutoReview(sessionId, "off");
              clearAutoReview(sessionId);
            } else if (id === "project:toggle") {
              const next = !config.projectEnabled;
              saveProjectAutoReview(cwd, next);
              if (!next && config.sessionMode === "inherit") {
                clearAutoReview(sessionId);
              }
            }
            close();
          }}
        />
      ) : null}
    </div>
  );
}
