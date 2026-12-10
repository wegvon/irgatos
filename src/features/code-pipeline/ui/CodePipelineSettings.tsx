import { useEffect, useState, useSyncExternalStore } from "react";
import {
  Check,
  GitMerge,
  GitPullRequest,
  Play,
  RefreshCw,
} from "../../../shared/ui/icons";
import { gitGithubViewer } from "../../../platform/tauri/fs";
import { projectName } from "../../../shared/lib/paths";
import type { RecentProject } from "../../projects/model/recents";
import { COMPLETION_GATE_PRESETS } from "../../sessions/model/completionGate";
import { ModelControlPills, ModelPicker } from "../../sessions/ui/ModelPicker";
import { HARNESS_TITLE, type HarnessId } from "../../sessions/model/session";
import {
  DEFAULT_COMMAND_PREFIX,
  MAX_PATCH_ROUNDS,
  MIN_PATCH_ROUNDS,
  TARGET_SCORE_PRESETS,
  loadCodePipelineSettings,
  saveCodePipelineSettings,
  subscribeCodePipelineSettings,
  type CodePipelineSettings,
  type PipelineMergeMethod,
  type PipelineModelChoice,
} from "../model/pipelineSettings";
import {
  getRegisteredPipelineHost,
  runCodePipeline,
} from "../model/pipelineRunner";
import {
  loadProjectAutoReview,
  saveProjectAutoReview,
  subscribeAutoReviewConfig,
} from "../model/autoReview";
import { parseRemotePath } from "../../connections/model/remoteProjects";
import type { PatchRoundEffort } from "../model/patchRoundEffort";

const PATCH_ROUND_EFFORT_OPTIONS: [PatchRoundEffort, string][] = [
  ["low", "Düşük"],
  ["medium", "Orta"],
  ["inherit", "Sohbetle aynı"],
];

const MERGE_METHODS: { id: PipelineMergeMethod; label: string; desc: string }[] = [
  { id: "squash", label: "Squash & Merge", desc: "Tek temiz commit olarak birleştirir (önerilen)" },
  { id: "merge", label: "Merge Commit", desc: "Branch geçmişini koruyarak birleştirir" },
  { id: "rebase", label: "Rebase & Merge", desc: "Commit'leri doğrusal olarak ekler" },
];

const POLL_PRESETS = [
  { seconds: 30, label: "30 sn" },
  { seconds: 60, label: "60 sn" },
  { seconds: 120, label: "2 dk" },
  { seconds: 300, label: "5 dk" },
];

function Switch({
  checked,
  label,
  onChange,
}: {
  checked: boolean;
  label: string;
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
        onClick={() => onChange(!checked)}
        className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${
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

function RoleModelRow({
  title,
  description,
  choice,
  project,
  onChange,
}: {
  title: string;
  description: string;
  choice: PipelineModelChoice;
  project?: string;
  onChange: (next: PipelineModelChoice) => void;
}) {
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-stroke/80 bg-content/[0.02] p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-[12.5px] font-medium text-content">{title}</div>
          <p className="mt-0.5 text-[11.5px] text-content/55">{description}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <ModelPicker
            harness={choice.harness}
            model={choice.model}
            values={choice.modelSettings}
            project={project}
            side="bottom"
            onChange={(harness: HarnessId, model: string) =>
              onChange({ harness, model, modelSettings: {} })
            }
            onSettingsChange={(modelSettings) =>
              onChange({ ...choice, modelSettings })
            }
          />
          <ModelControlPills
            harness={choice.harness}
            model={choice.model}
            values={choice.modelSettings}
            onSettingsChange={(modelSettings) =>
              onChange({ ...choice, modelSettings })
            }
          />
        </div>
      </div>
    </div>
  );
}

export function CodePipelineSettings({
  cwd,
  recents = [],
}: {
  cwd?: string;
  recents?: RecentProject[];
}) {
  const settings = useSyncExternalStore(
    subscribeCodePipelineSettings,
    loadCodePipelineSettings,
    loadCodePipelineSettings,
  );
  const [, setAutoReviewTick] = useState(0);
  useEffect(
    () => subscribeAutoReviewConfig(() => setAutoReviewTick((n) => n + 1)),
    [],
  );
  const [viewer, setViewer] = useState<string | null>(null);
  const [viewerLoading, setViewerLoading] = useState(false);
  const [authorsText, setAuthorsText] = useState(
    settings.githubTrigger.allowedAuthors.join(", "),
  );
  const [reposText, setReposText] = useState(
    settings.githubTrigger.repos.join(", "),
  );
  const [savedFlash, setSavedFlash] = useState(false);

  // Quick launcher state
  const [quickProject, setQuickProject] = useState(
    cwd || recents[0]?.path || "",
  );
  const [quickTask, setQuickTask] = useState("");
  const [quickError, setQuickError] = useState<string>();
  const [quickStarted, setQuickStarted] = useState(false);

  useEffect(() => {
    setAuthorsText(settings.githubTrigger.allowedAuthors.join(", "));
    setReposText(settings.githubTrigger.repos.join(", "));
  }, [settings.githubTrigger.allowedAuthors, settings.githubTrigger.repos]);

  const probeViewer = () => {
    setViewerLoading(true);
    void gitGithubViewer()
      .then((login) => setViewer(login))
      .catch(() => setViewer(null))
      .finally(() => setViewerLoading(false));
  };

  useEffect(() => {
    probeViewer();
  }, []);

  const update = (patch: Partial<CodePipelineSettings>) => {
    saveCodePipelineSettings({ ...settings, ...patch });
    setSavedFlash(true);
    window.setTimeout(() => setSavedFlash(false), 1400);
  };

  const updateGithub = (
    patch: Partial<CodePipelineSettings["githubTrigger"]>,
  ) => {
    update({
      githubTrigger: { ...settings.githubTrigger, ...patch },
    });
  };

  const crossModelActive =
    settings.builder.harness !== settings.reviewer.harness ||
    settings.builder.model !== settings.reviewer.model;

  const startQuickRun = () => {
    const project = quickProject.trim();
    const instruction = quickTask.trim();
    if (!project) {
      setQuickError("Önce bir proje seç.");
      return;
    }
    if (!instruction) {
      setQuickError("Yapılacak görevi kısaca yaz.");
      return;
    }
    if (!getRegisteredPipelineHost()) {
      setQuickError("Irgatos oturum motoru henüz hazır değil.");
      return;
    }
    setQuickError(undefined);
    const title = instruction.split(/\r?\n/)[0]?.slice(0, 72) || "Code Pipeline";
    void runCodePipeline({
      title,
      instruction,
      projectCwd: project,
      mode: "implement",
    });
    setQuickTask("");
    setQuickStarted(true);
    window.setTimeout(() => setQuickStarted(false), 3000);
  };

  return (
    <div className="flex flex-col gap-5">
      {/* 1. Master + Role Model Pickers */}
      <section
        data-setting-id="code-pipeline-models"
        className="flex flex-col gap-3 rounded-xl border border-stroke p-4"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <GitPullRequest className="size-4 text-accent" />
              <h3 className="text-[13.5px] font-medium">
                Yaz → Doğrula → Review → Patch Modelleri
              </h3>
              {savedFlash ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] text-emerald-600 dark:text-emerald-400">
                  <Check className="size-3" /> Kaydedildi
                </span>
              ) : null}
            </div>
            <p className="mt-1 text-[12px] text-content/55">
              Her rol için sağlayıcıyı ve modeli buradan seçebilirsin. Yeni modeller
              eklendiğinde kod değiştirmeden doğrudan listeden güncellenir.
            </p>
          </div>
          <Switch
            checked={settings.enabled}
            label="Code Pipeline etkin"
            onChange={(enabled) => update({ enabled })}
          />
        </div>

        <RoleModelRow
          title="1. Yazıcı Irgat (Builder)"
          description="İzole git worktree içinde kodu yazar ve ilk doğrulamayı yapar."
          choice={settings.builder}
          project={cwd}
          onChange={(builder) => update({ builder })}
        />

        <RoleModelRow
          title="2. Denetçi Irgat (Reviewer)"
          description="Her turda taze bir oturumda yalnızca diff ve test çıktısına bakarak bağımsız review yapar."
          choice={settings.reviewer}
          project={cwd}
          onChange={(reviewer) => update({ reviewer })}
        />

        <div className="flex items-center justify-between rounded-lg bg-content/[0.03] px-3 py-2 text-[11.5px]">
          <span className="text-content/65">
            {crossModelActive
              ? `Çapraz-model review aktif: ${HARNESS_TITLE[settings.builder.harness]} yazar → ${HARNESS_TITLE[settings.reviewer.harness]} inceler.`
              : "Aynı model taze/bağımsız bir oturumda kendi diff'ini denetler."}
          </span>
        </div>

        <div className="flex flex-col gap-2 rounded-lg border border-stroke/80 bg-content/[0.02] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-[12.5px] font-medium text-content">
                3. Yamalayıcı (Patcher)
              </div>
              <p className="mt-0.5 text-[11.5px] text-content/55">
                Review bulgu çıkarırsa veya testler kalırsa düzeltmeyi kimin yapacağı.
              </p>
            </div>
            <div className="flex items-center gap-1 rounded-lg border border-stroke p-0.5 text-[11.5px]">
              <button
                type="button"
                onClick={() => update({ patcherMode: "builder" })}
                className={`rounded-md px-2.5 py-1 transition-colors ${
                  settings.patcherMode === "builder"
                    ? "bg-accent text-white"
                    : "text-content/65 hover:text-content"
                }`}
              >
                Yazıcı oturumu (önerilen)
              </button>
              <button
                type="button"
                onClick={() => update({ patcherMode: "custom" })}
                className={`rounded-md px-2.5 py-1 transition-colors ${
                  settings.patcherMode === "custom"
                    ? "bg-accent text-white"
                    : "text-content/65 hover:text-content"
                }`}
              >
                Ayrı model seç
              </button>
            </div>
          </div>
          {settings.patcherMode === "custom" ? (
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              <ModelPicker
                harness={settings.patcher.harness}
                model={settings.patcher.model}
                values={settings.patcher.modelSettings}
                project={cwd}
                side="bottom"
                onChange={(harness: HarnessId, model: string) =>
                  update({ patcher: { harness, model, modelSettings: {} } })
                }
                onSettingsChange={(modelSettings) =>
                  update({ patcher: { ...settings.patcher, modelSettings } })
                }
              />
            </div>
          ) : null}
        </div>
      </section>

      {/* 2. Verification, Patch Rounds, Auto-PR & 1-Click Merge */}
      <section
        data-setting-id="code-pipeline-delivery"
        className="flex flex-col gap-3.5 rounded-xl border border-stroke p-4"
      >
        <div>
          <div className="flex items-center gap-2">
            <GitMerge className="size-4 text-accent" />
            <h3 className="text-[13.5px] font-medium">
              Doğrulama, Otomatik PR & Tek Tık Merge
            </h3>
          </div>
          <p className="mt-1 text-[12px] text-content/55">
            Review onaylandığında Irgatos commit atıp PR açar, bildirim gönderir ve Fleet
            ekranında tek tıkla merge butonu sunar.
          </p>
        </div>

        {/* Max Patch Rounds */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-[12.5px] font-medium">Maksimum Patch Turu</div>
            <div className="text-[11.5px] text-content/50">
              Sonsuz döngüyü önler; limit dolarsa Fleet'te sana karar kartı düşer.
            </div>
          </div>
          <div className="flex items-center gap-1">
            {Array.from(
              { length: MAX_PATCH_ROUNDS - MIN_PATCH_ROUNDS + 1 },
              (_, i) => MIN_PATCH_ROUNDS + i,
            ).map((n) => (
              <button
                key={n}
                type="button"
                aria-pressed={settings.maxPatchRounds === n}
                onClick={() => update({ maxPatchRounds: n })}
                className={`h-7 w-8 rounded-md border text-[12px] font-medium transition-colors ${
                  settings.maxPatchRounds === n
                    ? "border-accent bg-accent text-white"
                    : "border-stroke text-content/70 hover:bg-content/5"
                }`}
              >
                {n}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-[12.5px] font-medium">Patch Turu Düşünme Seviyesi</div>
            <div className="text-[11.5px] text-content/50">
              Review bulgularını düzeltirken daha düşük seviye kullanarak kotadan tasarruf eder. Zaten
              düşük olan sohbeti yükseltmez.
            </div>
          </div>
          <div className="flex items-center gap-1">
            {PATCH_ROUND_EFFORT_OPTIONS.map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={settings.patchRoundEffort === value}
                onClick={() => update({ patchRoundEffort: value })}
                className={`h-7 rounded-md border px-2.5 text-[12px] font-medium transition-colors ${
                  settings.patchRoundEffort === value
                    ? "border-accent bg-accent text-white"
                    : "border-stroke text-content/70 hover:bg-content/5"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* Kaggle-Lite Target Score */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-[12.5px] font-medium">
              Hedef Review Skoru (Kaggle-Lite)
            </div>
            <div className="text-[11.5px] text-content/50">
              Sert DQ kapıları + 10 üzerinden puanlama; bu skorun altı otomatik Patch'e döner.
            </div>
          </div>
          <div className="flex items-center gap-1">
            {TARGET_SCORE_PRESETS.map((score) => (
              <button
                key={score}
                type="button"
                aria-pressed={settings.targetScore === score}
                onClick={() => update({ targetScore: score })}
                className={`h-7 rounded-md border px-2.5 text-[12px] font-medium transition-colors ${
                  settings.targetScore === score
                    ? "border-emerald-500 bg-emerald-500 text-white"
                    : "border-stroke text-content/70 hover:bg-content/5"
                }`}
              >
                {score.toFixed(1)}/10
              </button>
            ))}
          </div>
        </div>

        <label className="flex cursor-pointer items-center justify-between gap-3">
          <div>
            <div className="text-[12.5px] font-medium">
              2. Patch turunda taze oturum aç
            </div>
            <div className="text-[11.5px] text-content/50">
              İlk yama yetmezse şişmiş bağlamı sıfırlayıp aynı branch'te temiz oturumla yamalar.
            </div>
          </div>
          <Switch
            checked={settings.freshPatchOnRetry}
            label="2. Patch turunda taze oturum aç"
            onChange={(freshPatchOnRetry) => update({ freshPatchOnRetry })}
          />
        </label>

        {/* Verification command */}
        <div className="flex flex-col gap-1.5">
          <div className="text-[12.5px] font-medium">
            Lokal Doğrulama Komutu (Opsiyonel)
          </div>
          <div className="flex flex-wrap gap-1">
            <button
              type="button"
              onClick={() => update({ verificationCommand: "" })}
              className={`rounded-md border px-2 py-0.5 text-[11px] ${
                !settings.verificationCommand
                  ? "border-accent bg-accent/10 text-accent"
                  : "border-stroke text-content/65 hover:text-content"
              }`}
            >
              Proje Completion Gate'ini kullan
            </button>
            {COMPLETION_GATE_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                onClick={() => update({ verificationCommand: preset.command })}
                className={`rounded-md border px-2 py-0.5 text-[11px] ${
                  settings.verificationCommand === preset.command
                    ? "border-accent bg-accent/10 text-accent"
                    : "border-stroke text-content/65 hover:text-content"
                }`}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <input
            type="text"
            value={settings.verificationCommand}
            onChange={(e) => update({ verificationCommand: e.target.value })}
            placeholder="Boş bırakırsan projenin Completion Gate komutu kullanılır (ör. npm test)"
            className="w-full rounded-lg border border-stroke bg-transparent px-3 py-1.5 font-mono text-[12px] text-content placeholder:font-sans placeholder:text-content/35 focus:border-accent focus:outline-none"
          />
        </div>

        {/* Auto PR + Notification + Worktree cleanup */}
        <div className="flex flex-col gap-2.5 border-t border-stroke/60 pt-3">
          <label className="flex cursor-pointer items-center justify-between gap-3">
            <div>
              <div className="text-[12.5px] font-medium">
                Review onaylanınca otomatik Commit + Push + PR aç
              </div>
              <div className="text-[11.5px] text-content/50">
                Değişiklikleri izole branch'te commitler, push eder ve GitHub PR açar.
              </div>
            </div>
            <Switch
              checked={settings.autoCreatePr}
              label="Otomatik commit ve PR aç"
              onChange={(autoCreatePr) => update({ autoCreatePr })}
            />
          </label>

          <label className="flex cursor-pointer items-center justify-between gap-3">
            <div>
              <div className="text-[12.5px] font-medium">
                PR hazır olunca bildirim gönder
              </div>
              <div className="text-[11.5px] text-content/50">
                PR açıldığında veya müdahale gerektiğinde masaüstü bildirimi ve sesli uyarı verir.
              </div>
            </div>
            <Switch
              checked={settings.notifyOnReady}
              label="Bildirim gönder"
              onChange={(notifyOnReady) => update({ notifyOnReady })}
            />
          </label>

          <label className="flex cursor-pointer items-center justify-between gap-3">
            <div>
              <div className="text-[12.5px] font-medium">
                Merge sonrası geçici worktree'yi temizle
              </div>
              <div className="text-[11.5px] text-content/50">
                Tek tıkla merge ettikten sonra diskte gereksiz worktree klasörü bırakmaz.
              </div>
            </div>
            <Switch
              checked={settings.cleanupWorktreeAfterMerge}
              label="Merge sonrası worktree temizle"
              onChange={(cleanupWorktreeAfterMerge) =>
                update({ cleanupWorktreeAfterMerge })
              }
            />
          </label>
        </div>

        {/* Merge method */}
        <div className="flex flex-col gap-1.5 border-t border-stroke/60 pt-3">
          <div className="text-[12.5px] font-medium">Tek Tık Merge Yöntemi</div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {MERGE_METHODS.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={settings.mergeMethod === item.id}
                onClick={() => update({ mergeMethod: item.id })}
                className={`flex flex-col items-start rounded-lg border p-2.5 text-left transition-colors ${
                  settings.mergeMethod === item.id
                    ? "border-accent bg-accent/10"
                    : "border-stroke hover:bg-content/5"
                }`}
              >
                <span className="text-[12px] font-medium text-content">
                  {item.label}
                </span>
                <span className="mt-0.5 text-[11px] text-content/55">
                  {item.desc}
                </span>
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* 3. Per-Project Auto Review Defaults */}
      <section
        data-setting-id="code-pipeline-project-defaults"
        className="flex flex-col gap-3 rounded-xl border border-stroke p-4"
      >
        <div>
          <h3 className="text-[13.5px] font-medium">
            Proje Bazlı Varsayılan Auto Review (Normal Sohbetler)
          </h3>
          <p className="mt-1 text-[12px] text-content/55">
            Açık olan projelerde normal sohbette ajan kod değiştirip turu bitirdiğinde
            Denetçi Irgat otomatik review + patch yapar. Kod değişmeyen soru-cevaplarda
            çalışmaz. Her sohbetin kendi üst çubuğundan tek tıkla geçersiz kılabilirsin.
          </p>
        </div>

        {recents.length === 0 ? (
          <p className="text-[12px] text-content/45">
            Henüz kayıtlı proje yok. Bir proje açtığında burada listelenir.
          </p>
        ) : (
          <ul className="flex flex-col divide-y divide-stroke/60 rounded-lg border border-stroke/80">
            {recents.map((item) => {
              const enabled = loadProjectAutoReview(item.path);
              const remote = Boolean(parseRemotePath(item.path));
              return (
                <li
                  key={item.path}
                  className="flex items-center justify-between gap-3 px-3 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[12.5px] font-medium text-content">
                        {projectName(item.path)}
                      </span>
                      {remote ? (
                        <span className="rounded bg-sky-500/10 px-1.5 py-0.5 text-[10px] text-sky-600 dark:text-sky-400">
                          Remote
                        </span>
                      ) : null}
                    </div>
                    <div className="truncate font-mono text-[11px] text-content/45">
                      {item.path}
                    </div>
                  </div>
                  <Switch
                    checked={enabled}
                    label={`${projectName(item.path)} varsayılan Auto Review`}
                    onChange={(next) => saveProjectAutoReview(item.path, next)}
                  />
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* 4. GitHub /irgat Comment Trigger (Zero-CI) */}
      <section
        data-setting-id="code-pipeline-github"
        className="flex flex-col gap-3.5 rounded-xl border border-stroke p-4"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-[13.5px] font-medium">
              GitHub <code className="rounded bg-content/10 px-1 py-0.5 text-[12px]">{settings.githubTrigger.commandPrefix}</code> Yorum Tetikleyici (0 CI Maliyeti)
            </h3>
            <p className="mt-1 text-[12px] text-content/55">
              GitHub Actions veya 3. parti uygulama olmadan çalışır. Bir Issue veya PR
              altına{" "}
              <code className="rounded bg-content/10 px-1">{settings.githubTrigger.commandPrefix} bunu düzelt</code>{" "}
              veya{" "}
              <code className="rounded bg-content/10 px-1">{settings.githubTrigger.commandPrefix} review</code>{" "}
              yazdığında Irgatos yerel olarak uyanıp işler.
            </p>
          </div>
          <Switch
            checked={settings.githubTrigger.enabled}
            label="GitHub yorum tetikleyici etkin"
            onChange={(enabled) => updateGithub({ enabled })}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-content/[0.03] px-3 py-2 text-[12px]">
          <div className="flex items-center gap-2">
            <span
              className={`size-2 rounded-full ${
                viewer ? "bg-emerald-500" : "bg-amber-500"
              }`}
            />
            <span>
              {viewer
                ? `Bağlı GitHub hesabı: @${viewer}`
                : "GitHub CLI (gh) oturumu tespit edilemedi"}
            </span>
          </div>
          <button
            type="button"
            onClick={probeViewer}
            disabled={viewerLoading}
            className="inline-flex items-center gap-1 rounded-md border border-stroke px-2 py-0.5 text-[11px] text-content/75 hover:bg-content/5"
          >
            <RefreshCw className={`size-3 ${viewerLoading ? "animate-spin" : ""}`} />
            Yenile
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1">
            <span className="text-[12px] font-medium">Komut Öneki</span>
            <input
              type="text"
              value={settings.githubTrigger.commandPrefix}
              onChange={(e) =>
                updateGithub({
                  commandPrefix: e.target.value || DEFAULT_COMMAND_PREFIX,
                })
              }
              placeholder="/irgat"
              className="rounded-lg border border-stroke bg-transparent px-3 py-1.5 font-mono text-[12px] focus:border-accent focus:outline-none"
            />
          </label>

          <div className="flex flex-col gap-1">
            <span className="text-[12px] font-medium">Kontrol Sıklığı</span>
            <div className="flex items-center gap-1">
              {POLL_PRESETS.map((preset) => (
                <button
                  key={preset.seconds}
                  type="button"
                  onClick={() =>
                    updateGithub({ pollIntervalSeconds: preset.seconds })
                  }
                  className={`flex-1 rounded-md border py-1.5 text-[11.5px] ${
                    settings.githubTrigger.pollIntervalSeconds === preset.seconds
                      ? "border-accent bg-accent text-white"
                      : "border-stroke text-content/70 hover:bg-content/5"
                  }`}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <label className="flex flex-col gap-1">
          <span className="text-[12px] font-medium">
            Yetkili GitHub Kullanıcıları (Güvenlik)
          </span>
          <input
            type="text"
            value={authorsText}
            onChange={(e) => setAuthorsText(e.target.value)}
            onBlur={() =>
              updateGithub({
                allowedAuthors: authorsText
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean),
              })
            }
            placeholder={
              viewer
                ? `Boş bırakırsan sadece @${viewer} komut verebilir`
                : "Boş bırakırsan yalnızca aktif gh kullanıcısı yetkilidir"
            }
            className="rounded-lg border border-stroke bg-transparent px-3 py-1.5 text-[12px] focus:border-accent focus:outline-none"
          />
          <span className="text-[11px] text-content/45">
            Başkalarının PR/Issue yorumları makinede kesinlikle kod çalıştıramaz.
          </span>
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-[12px] font-medium">
            İzlenecek Repolar (Opsiyonel)
          </span>
          <input
            type="text"
            value={reposText}
            onChange={(e) => setReposText(e.target.value)}
            onBlur={() =>
              updateGithub({
                repos: reposText
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean),
              })
            }
            placeholder="Boş bırakırsan Irgatos'taki tüm lokal GitHub projelerin izlenir (ör. owner/repo1, owner/repo2)"
            className="rounded-lg border border-stroke bg-transparent px-3 py-1.5 font-mono text-[12px] placeholder:font-sans focus:border-accent focus:outline-none"
          />
        </label>

        <label className="flex cursor-pointer items-center justify-between gap-3">
          <div>
            <div className="text-[12.5px] font-medium">
              GitHub'a özet yorum bırak
            </div>
            <div className="text-[11.5px] text-content/50">
              İş bittiğinde ilgili Issue veya PR altına PR linkini ve review özetini yazar.
            </div>
          </div>
          <Switch
            checked={settings.githubTrigger.postComments}
            label="GitHub'a özet yorum bırak"
            onChange={(postComments) => updateGithub({ postComments })}
          />
        </label>
      </section>

      {/* 4. Quick Launch */}
      <section
        data-setting-id="code-pipeline-quick-launch"
        className="flex flex-col gap-3 rounded-xl border border-stroke p-4"
      >
        <div>
          <h3 className="text-[13.5px] font-medium">Hızlı Pipeline Başlat</h3>
          <p className="mt-1 text-[12px] text-content/55">
            GitHub'a gitmeden doğrudan buradan bir Yaz → Review → Patch → PR görevi
            başlatabilirsin. İlerlemeyi Fleet ekranından takip edip tek tıkla merge edersin.
          </p>
        </div>

        {recents.length > 0 ? (
          <select
            value={quickProject}
            onChange={(e) => setQuickProject(e.target.value)}
            className="rounded-lg border border-stroke bg-transparent px-3 py-1.5 text-[12px] text-content focus:border-accent focus:outline-none"
          >
            {recents.map((item) => (
              <option key={item.path} value={item.path}>
                {projectName(item.path)} — {item.path}
              </option>
            ))}
          </select>
        ) : (
          <input
            type="text"
            value={quickProject}
            onChange={(e) => setQuickProject(e.target.value)}
            placeholder="/proje/klasoru"
            className="rounded-lg border border-stroke bg-transparent px-3 py-1.5 font-mono text-[12px] focus:border-accent focus:outline-none"
          />
        )}

        <textarea
          rows={3}
          value={quickTask}
          onChange={(e) => setQuickTask(e.target.value)}
          placeholder="Örn: Login ekranındaki şifre sıfırlama hatasını düzelt ve testini ekle…"
          className="w-full resize-y rounded-lg border border-stroke bg-transparent px-3 py-2 text-[12.5px] text-content placeholder:text-content/35 focus:border-accent focus:outline-none"
        />

        {quickError ? (
          <p className="text-[12px] text-red-500">{quickError}</p>
        ) : null}

        <div className="flex items-center justify-between gap-2">
          {quickStarted ? (
            <span className="inline-flex items-center gap-1 text-[12px] text-emerald-600 dark:text-emerald-400">
              <Check className="size-3.5" /> Pipeline başlatıldı — Fleet ekranından takip edebilirsin.
            </span>
          ) : (
            <span className="text-[11.5px] text-content/45">
              İzole worktree'de çalışır; mevcut değişikliklerine dokunmaz.
            </span>
          )}
          <button
            type="button"
            onClick={startQuickRun}
            disabled={!settings.enabled}
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-[12px] font-medium text-white hover:opacity-90 disabled:opacity-40"
          >
            <Play className="size-3.5" />
            Pipeline Başlat
          </button>
        </div>
      </section>
    </div>
  );
}
