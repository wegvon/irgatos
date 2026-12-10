import { listen } from "@tauri-apps/api/event";
import { ask } from "@tauri-apps/plugin-dialog";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { projectName } from "../../../shared/lib/paths";
import { RefreshCw } from "../../../shared/ui/icons";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import { parseRemotePath } from "../../connections/model/remoteProjects";
import type { RecentProject } from "../../projects/model/recents";
import {
  SEMANTIC_AUTO_REFRESH_PRESETS,
  SEMANTIC_INDEX_EVENT,
  buildSemanticIndex,
  cancelSemanticIndex,
  indexableProjects,
  loadSemanticAutoRefresh,
  loadSemanticIndexStatus,
  loadSemanticSearchSettings,
  removeSemanticIndex,
  saveSemanticAutoRefresh,
  saveSemanticSearchSettings,
  semanticIndexSummaryWithTime,
  subscribeSemanticAutoRefresh,
  type SemanticAutoRefreshSettings,
  type SemanticIndexStatus,
  type SemanticSearchSettings,
} from "../model/semanticSearch";

function SectionCard({
  id,
  title,
  description,
  action,
  children,
}: {
  id: string;
  title: ReactNode;
  description?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      id={`setting-${id}`}
      data-setting-id={id}
      className="pt-8 first:pt-0"
    >
      <div className="flex items-end gap-4 pb-2.5">
        <div className="min-w-0 flex-1">
          <h2 className="text-[13px] font-semibold text-content">{title}</h2>
          {description ? (
            <p className="mt-1 text-[12px] leading-relaxed text-content/45">
              {description}
            </p>
          ) : null}
        </div>
        {action ? <div className="shrink-0 pb-0.5">{action}</div> : null}
      </div>
      <div
        data-setting-group
        className="overflow-hidden rounded-xl border border-content/10 bg-content/3"
      >
        {children}
      </div>
    </section>
  );
}

function SettingRow({
  label,
  description,
  children,
}: {
  label: ReactNode;
  description?: string;
  children?: ReactNode;
}) {
  return (
    <div className="settings-row flex items-start gap-6 border-b border-content/5 px-4 py-3.5 last:border-b-0">
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium text-content">{label}</div>
        {description ? (
          <p className="mt-1 text-[12px] leading-relaxed text-content/45">
            {description}
          </p>
        ) : null}
      </div>
      <div className="settings-row-control flex min-w-0 max-w-[60%] shrink-0 flex-wrap items-center justify-end gap-2">
        {children}
      </div>
    </div>
  );
}

function ClearSwitch({
  checked,
  label,
  disabled = false,
  onChange,
}: {
  checked: boolean;
  label: string;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <span className="inline-flex shrink-0 items-center gap-2">
      <span
        className={`rounded-full px-1.5 py-0.5 text-[10.5px] font-medium ${
          checked
            ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
            : "bg-content/8 text-content/45"
        }`}
      >
        {checked ? "Açık" : "Kapalı"}
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={`relative h-5 w-9 shrink-0 rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
          checked ? "bg-emerald-500" : "bg-content/20"
        }`}
      >
        <span
          className={`absolute top-0.5 size-4 rounded-full bg-white shadow-xs transition-[left] ${
            checked ? "left-4.5" : "left-0.5"
          }`}
        />
      </button>
    </span>
  );
}

type BatchProgress = {
  current: number;
  total: number;
  activeRoot: string;
};

/** Wait until a started project's indexing pass leaves the `indexing` state. */
async function waitForProjectFinish(
  root: string,
  isCancelled: () => boolean,
): Promise<void> {
  let seenIndexing = false;
  // Poll every 1.2s; indexing runs in Rust background thread and emits events.
  for (let attempt = 0; attempt < 3600; attempt++) {
    if (isCancelled()) return;
    await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 400 : 1200));
    if (isCancelled()) return;
    try {
      const [status] = await loadSemanticIndexStatus([root]);
      if (!status) return;
      if (status.state === "indexing") {
        seenIndexing = true;
        continue;
      }
      // Once it is no longer indexing (or finished immediately with 0 changes), move on.
      if (seenIndexing || attempt >= 1) return;
    } catch {
      return;
    }
  }
}

/** Dedicated Settings page for Semantic Search, periodic auto-updates, and per-project indexes. */
export function SemanticSearchPage({
  cwd,
  recents,
}: {
  cwd?: string;
  recents?: RecentProject[];
}) {
  const [settings, setSettings] = useState<SemanticSearchSettings | null>(null);
  const [endpoint, setEndpoint] = useState("");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statuses, setStatuses] = useState<Record<string, SemanticIndexStatus>>(
    {},
  );
  const [working, setWorking] = useState<string | null>(null);
  const [batch, setBatch] = useState<BatchProgress | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const batchCancelRef = useRef(false);
  const mountedRef = useRef(true);

  const autoRefresh = useSyncExternalStore(
    subscribeSemanticAutoRefresh,
    loadSemanticAutoRefresh,
    loadSemanticAutoRefresh,
  );

  const projects = useMemo(
    () => indexableProjects(cwd, recents),
    [cwd, recents],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      batchCancelRef.current = true;
    };
  }, []);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    void loadSemanticSearchSettings()
      .then((next) => {
        if (!mountedRef.current) return;
        setSettings(next);
        setEndpoint(next.endpoint);
      })
      .catch((reason: unknown) => {
        if (mountedRef.current) setError(String(reason));
      });
  }, []);

  const refreshStatus = useCallback(() => {
    if (!projects.length) return;
    void loadSemanticIndexStatus(projects)
      .then((list) => {
        if (!mountedRef.current) return;
        setStatuses(Object.fromEntries(list.map((s) => [s.root, s])));
        setNow(Date.now());
      })
      .catch(() => {});
  }, [projects]);

  useEffect(() => {
    refreshStatus();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unlisten = listen(SEMANTIC_INDEX_EVENT, () => {
      clearTimeout(timer);
      timer = setTimeout(refreshStatus, 300);
    }).catch(() => undefined);
    return () => {
      clearTimeout(timer);
      void unlisten.then((stop) => stop?.());
    };
  }, [refreshStatus]);

  const save = async (patch: {
    enabled?: boolean;
    endpoint?: string;
    key?: string;
  }) => {
    if (!settings) return;
    setBusy(true);
    setError(null);
    try {
      const next = await saveSemanticSearchSettings({
        enabled: patch.enabled ?? settings.enabled,
        endpoint: patch.endpoint ?? settings.endpoint,
        key: patch.key,
      });
      setSettings(next);
      setEndpoint(next.endpoint);
      if (patch.key !== undefined) setKey("");
      refreshStatus();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      setEndpoint(settings.endpoint);
    } finally {
      setBusy(false);
    }
  };

  const updateSchedule = (patch: Partial<SemanticAutoRefreshSettings>) => {
    saveSemanticAutoRefresh({ ...autoRefresh, ...patch });
  };

  const run = async (root: string, action: () => Promise<void>) => {
    setWorking(root);
    setError(null);
    try {
      await action();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setWorking(null);
      refreshStatus();
    }
  };

  const rebuild = async (root: string) => {
    const confirmed = await ask(
      `Embed every file in ${projectName(root)} again? Until it finishes, agents search a partial index. A large project takes an hour or more.`,
      {
        title: "Rebuild index",
        kind: "warning",
        okLabel: "Rebuild",
        cancelLabel: "Cancel",
      },
    );
    if (confirmed) await run(root, () => buildSemanticIndex(root, true));
  };

  const remove = async (root: string) => {
    const confirmed = await ask(
      `Delete the semantic index of ${projectName(root)}? Agents fall back to plain text search there, and nothing is sent to the embedding service for it until you index it again.`,
      {
        title: "Remove index",
        kind: "warning",
        okLabel: "Remove",
        cancelLabel: "Cancel",
      },
    );
    if (confirmed) await run(root, () => removeSemanticIndex(root));
  };

  const updateAllProjects = async () => {
    if (!enabled || !projects.length || batch) return;
    batchCancelRef.current = false;
    setError(null);
    const queue = [...projects];
    try {
      for (let i = 0; i < queue.length; i++) {
        if (batchCancelRef.current || !mountedRef.current) break;
        const root = queue[i]!;
        setBatch({ current: i + 1, total: queue.length, activeRoot: root });
        try {
          await buildSemanticIndex(root, false);
          refreshStatus();
          await waitForProjectFinish(
            root,
            () => batchCancelRef.current || !mountedRef.current,
          );
        } catch (reason) {
          if (mountedRef.current) {
            setError(
              `${projectName(root)}: ${reason instanceof Error ? reason.message : String(reason)}`,
            );
          }
        }
        refreshStatus();
      }
    } finally {
      if (mountedRef.current) {
        setBatch(null);
        refreshStatus();
      }
    }
  };

  const stopBatchUpdate = async () => {
    batchCancelRef.current = true;
    const activeRoot = batch?.activeRoot;
    if (activeRoot) {
      await cancelSemanticIndex(activeRoot).catch(() => {});
    }
    setBatch(null);
    refreshStatus();
  };

  const inputClass =
    "min-w-0 flex-1 bg-transparent text-[12px] text-content outline-none placeholder:text-content/35";
  const fieldClass =
    "flex h-7 w-72 max-w-full shrink-0 items-center rounded-md border border-content/10 px-2 focus-within:border-content/20";
  const ready = !!settings?.endpoint && !!settings?.hasKey;
  const enabled = !!settings?.enabled;
  const anyIndexing = projects.some(
    (root) => statuses[root]?.state === "indexing",
  );
  const indexedCount = projects.filter((root) => {
    const state = statuses[root]?.state;
    return state === "complete" || state === "partial";
  }).length;

  return (
    <>
      <SectionCard
        id="semantic-search-service"
        title="Semantic search"
        description="Lets agents find code by meaning with app code.search. It needs an EmbeddingGemma server with an OpenAI-style /v1/embeddings endpoint. The code of each project you index is sent to it, and so is every search query."
      >
        <SettingRow label="Endpoint" description="https, or http on this machine.">
          <label className={fieldClass}>
            <input
              value={endpoint}
              onChange={(event) => setEndpoint(event.target.value)}
              onBlur={() => {
                if (settings && endpoint.trim() !== settings.endpoint)
                  void save({ endpoint: endpoint.trim() });
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
              }}
              placeholder="https://embed.example.com"
              aria-label="Embedding endpoint"
              autoComplete="off"
              spellCheck={false}
              disabled={!settings}
              className={inputClass}
            />
          </label>
        </SettingRow>
        <SettingRow
          label="API key"
          description="Stored in Irgatos's app data, readable only by you. It never reaches the agents."
        >
          {settings?.hasKey ? (
            <>
              <span className="text-[12px] text-content/45">Saved</span>
              <SecondaryButton
                onClick={() => void save({ key: "", enabled: false })}
                disabled={busy}
              >
                Remove
              </SecondaryButton>
            </>
          ) : (
            <div className="flex max-w-full flex-wrap items-center gap-2">
              <label className={`${fieldClass} w-52`}>
                <input
                  type="password"
                  value={key}
                  onChange={(event) => setKey(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && key.trim())
                      void save({ key: key.trim() });
                  }}
                  aria-label="Embedding API key"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={!settings}
                  className={inputClass}
                />
              </label>
              <SecondaryButton
                onClick={() => void save({ key: key.trim() })}
                disabled={busy || !key.trim()}
              >
                {busy ? "Saving" : "Save"}
              </SecondaryButton>
            </div>
          )}
        </SettingRow>
        <SettingRow
          label="Semantic search"
          description={
            ready
              ? "Agents can call code.search, and indexed projects are kept up to date as they search."
              : settings?.endpoint
                ? "Save the API key above to turn this on."
                : "Save the endpoint and API key above to turn this on."
          }
        >
          <ClearSwitch
            label="Semantic search"
            checked={enabled}
            onChange={(on) => void save({ enabled: on })}
            disabled={busy || !ready}
          />
        </SettingRow>
        {error ? (
          <p className="border-b border-content/5 px-4 pb-3 text-[12px] text-red-400/90 last:border-b-0">
            {error}
          </p>
        ) : null}
      </SectionCard>

      <SectionCard
        id="semantic-search-schedule"
        title="Periyodik otomatik güncelleme"
        description="Irgatos 7/24 arka planda listedeki projeleri sırayla (tek tek) güncel tutar. Yalnızca değişen dosyalar tekrar embed edilir, böylece embedding sunucun ve remote makineler yorulmaz."
      >
        <SettingRow
          label="Güncelleme sıklığı"
          description={
            autoRefresh.intervalMinutes > 0
              ? `Her proje en fazla ${
                  SEMANTIC_AUTO_REFRESH_PRESETS.find(
                    (preset) => preset.minutes === autoRefresh.intervalMinutes,
                  )?.label ?? `${autoRefresh.intervalMinutes} dk`
                } arayla otomatik kontrol edilir.`
              : "Periyodik otomatik güncelleme kapalı. Projeler yalnızca manuel veya ajan aradığında güncellenir."
          }
        >
          <div
            role="radiogroup"
            aria-label="Periyodik güncelleme sıklığı"
            className="flex flex-wrap justify-end gap-1.5"
          >
            {SEMANTIC_AUTO_REFRESH_PRESETS.map((preset) => {
              const selected = autoRefresh.intervalMinutes === preset.minutes;
              const isOff = preset.minutes === 0;
              return (
                <button
                  key={preset.minutes}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() =>
                    updateSchedule({ intervalMinutes: preset.minutes })
                  }
                  className={`rounded-md border px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                    selected
                      ? isOff
                        ? "border-content/25 bg-content/12 text-content"
                        : "border-emerald-500/45 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                      : "border-content/10 bg-transparent text-content/55 hover:border-content/20 hover:text-content"
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
        </SettingRow>
        <SettingRow
          label="İndekslenmemiş projeleri de otomatik indeksle"
          description="Listedeki yeni veya henüz hiç indekslenmemiş projeler de sıraya alınır."
        >
          <ClearSwitch
            label="İndekslenmemiş projeleri otomatik indeksle"
            checked={autoRefresh.indexUnindexed}
            disabled={autoRefresh.intervalMinutes === 0}
            onChange={(next) => updateSchedule({ indexUnindexed: next })}
          />
        </SettingRow>
        <SettingRow
          label="Remote makinelerdeki projeleri dahil et"
          description="Bağlı SSH makinelerindeki (claude-eren, claude-ekin vb.) projeler de periyodik güncellenir."
        >
          <ClearSwitch
            label="Remote projeleri periyodik güncellemeye dahil et"
            checked={autoRefresh.includeRemote}
            disabled={autoRefresh.intervalMinutes === 0}
            onChange={(next) => updateSchedule({ includeRemote: next })}
          />
        </SettingRow>
      </SectionCard>

      <SectionCard
        id="semantic-search-projects"
        title={
          <span className="inline-flex items-center gap-2">
            <span>Semantic search indexes</span>
            {projects.length > 0 ? (
              <span className="rounded-full bg-content/8 px-2 py-0.5 text-[11px] font-normal text-content/55 tabular-nums">
                {indexedCount} / {projects.length}
              </span>
            ) : null}
          </span>
        }
        description="İlk indeksleme büyük projelerde zaman alabilir; sonraki geçişlerde yalnızca değişen dosyalar embed edilir. İndeksleme sürerken ajanlar mevcut indekste arama yapmaya devam edebilir."
        action={
          projects.length > 0 ? (
            batch ? (
              <div className="flex items-center gap-2">
                <span className="text-[11.5px] text-emerald-600 tabular-nums dark:text-emerald-400">
                  {batch.current} / {batch.total} ·{" "}
                  {projectName(batch.activeRoot)}
                </span>
                <SecondaryButton onClick={() => void stopBatchUpdate()}>
                  Durdur
                </SecondaryButton>
              </div>
            ) : (
              <SecondaryButton
                onClick={() => void updateAllProjects()}
                disabled={!enabled || anyIndexing || working !== null}
              >
                <span className="inline-flex items-center gap-1.5">
                  <RefreshCw className="size-3.5" strokeWidth={1.75} />
                  <span>Tümünü Güncelle</span>
                </span>
              </SecondaryButton>
            )
          ) : null
        }
      >
        {projects.length ? (
          projects.map((root) => {
            const status = statuses[root];
            const state = status?.state ?? "none";
            const pending = working === root;
            const remote = Boolean(parseRemotePath(root));
            return (
              <SettingRow
                key={root}
                label={
                  <span className="inline-flex items-center gap-1.5" title={root}>
                    <span>{projectName(root)}</span>
                    {remote ? (
                      <span className="rounded bg-sky-500/10 px-1.5 py-0.5 text-[10px] font-medium text-sky-600 dark:text-sky-400">
                        Remote
                      </span>
                    ) : null}
                  </span>
                }
                description={
                  status ? semanticIndexSummaryWithTime(status, now) : "Checking…"
                }
              >
                {state === "indexing" ? (
                  <SecondaryButton
                    onClick={() =>
                      void run(root, () => cancelSemanticIndex(root))
                    }
                    disabled={pending}
                  >
                    Stop
                  </SecondaryButton>
                ) : (
                  <SecondaryButton
                    onClick={() =>
                      void run(root, () => buildSemanticIndex(root, false))
                    }
                    disabled={pending || !enabled || batch !== null}
                  >
                    {state === "none" ? "Index" : "Update"}
                  </SecondaryButton>
                )}
                {state !== "none" ? (
                  <>
                    <SecondaryButton
                      onClick={() => void rebuild(root)}
                      disabled={
                        pending ||
                        !enabled ||
                        state === "indexing" ||
                        batch !== null
                      }
                    >
                      Rebuild
                    </SecondaryButton>
                    <SecondaryButton
                      onClick={() => void remove(root)}
                      disabled={pending || batch !== null}
                    >
                      Remove
                    </SecondaryButton>
                  </>
                ) : null}
              </SettingRow>
            );
          })
        ) : (
          <p className="px-4 py-3.5 text-[12px] text-content/45">
            Open a project to index it.
          </p>
        )}
      </SectionCard>
    </>
  );
}
