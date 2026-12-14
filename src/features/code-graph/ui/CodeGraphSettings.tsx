import { ask } from "@tauri-apps/plugin-dialog";
import { useMemo, useState } from "react";
import { projectName } from "../../../shared/lib/paths";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import { useRemoteMachines } from "../../connections/model/connections";
import type { RecentProject } from "../../projects/model/recents";
import {
  Group,
  Row,
  Segmented,
  Toggle,
} from "../../settings/ui/sections/primitives";
import {
  CODE_GRAPH_REFRESH_PRESETS,
  buildCodeGraph,
  cancelCodeGraph,
  codeGraphHost,
  codeGraphProjects,
  codeGraphStatusLine,
  installCodeGraph,
  notifyCodeGraphChanged,
  removeCodeGraph,
  saveCodeGraphSettings,
  type CodeGraphEnv,
  type CodeGraphSettings as Settings,
} from "../model/codeGraph";
import { useCodeGraphStatus } from "../model/useCodeGraphStatus";
import { CodeGraphViewerModal } from "./CodeGraphViewerModal";

/** The Graphify line in Settings: what is installed, or why it cannot be. */
export function codeGraphEnvLine(env: CodeGraphEnv | null): string {
  if (!env) return "Checking…";
  if (env.installing) return "Installing Graphify with uv…";
  if (env.installed)
    return env.mcpPath
      ? `Installed at ${env.graphifyPath}`
      : `Installed at ${env.graphifyPath}, but its MCP server was not found. Reinstall to add it.`;
  return env.uvPath
    ? 'Not installed. Install runs `uv tool install "graphifyy[mcp]"`.'
    : "Not installed, and uv is missing. Install uv first (`brew install uv`).";
}

/** The Graphify line for a connected machine. */
export function codeGraphHostLine(env: CodeGraphEnv | undefined): string {
  if (!env) return "Checking…";
  if (env.hostState === "hostUnsupported")
    return "Update Host gerekli: this machine's Irgatos Host predates code graphs. Update it in Settings > Connections.";
  if (env.hostState === "hostOffline") return "Machine is offline.";
  if (env.installing) return "Installing Graphify on this machine…";
  if (env.installError) return `Install failed: ${env.installError}`;
  if (env.installed)
    return env.mcpPath
      ? `Installed at ${env.graphifyPath}`
      : `Installed at ${env.graphifyPath}, but its MCP server was not found. Reinstall to add it.`;
  return env.uvPath
    ? 'Not installed. Kur runs `uv tool install "graphifyy[mcp]"` there.'
    : "Not installed. Kur installs uv (astral.sh) first, then Graphify.";
}

/** A project's name, with its machine's for one on a connected machine. */
export function codeGraphProjectLabel(
  root: string,
  machines: readonly { environmentId: string; name: string }[],
): string {
  const host = codeGraphHost(root);
  const machine = host
    ? machines.find((entry) => entry.environmentId === host)
    : undefined;
  return machine ? `${machine.name} · ${projectName(root)}` : projectName(root);
}

/**
 * Settings for Graphify code graphs: an offline structural map of each local
 * project, shared with Claude Code, Antigravity and Mistral Vibe over MCP.
 */
export function CodeGraphSettings({
  cwd,
  recents,
}: {
  cwd?: string;
  recents?: RecentProject[];
}) {
  const { machines } = useRemoteMachines();
  const hosts = useMemo(
    () => machines.map((machine) => machine.environmentId),
    [machines],
  );
  const projects = useMemo(
    () => codeGraphProjects(cwd, recents, hosts),
    [cwd, recents, hosts],
  );
  const {
    settings,
    setSettings,
    env,
    hostEnvs,
    statuses,
    installError,
    setInstallError,
    refresh,
  } = useCodeGraphStatus(projects, hosts);
  const [error, setError] = useState<string | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);

  const run = (action: () => Promise<unknown>) => {
    setError(null);
    action()
      .catch((reason: unknown) =>
        setError(reason instanceof Error ? reason.message : String(reason)),
      )
      .finally(refresh);
  };
  const save = (patch: Partial<Settings>) => {
    if (!settings) return;
    const next = { ...settings, ...patch };
    setSettings(next);
    run(() => saveCodeGraphSettings(next));
  };
  const remove = async (root: string) => {
    const confirmed = await ask(
      `Delete the code graph of ${projectName(root)}? Agents lose the graphify MCP server there until you build it again. The project itself is not touched.`,
      { title: "Remove code graph", kind: "warning" },
    );
    if (confirmed) run(() => removeCodeGraph(root));
  };

  const enabled = !!settings?.enabled;
  const installed = !!env?.installed;
  /** Whether Graphify is where `root` is built. */
  const installedFor = (root: string) => {
    const host = codeGraphHost(root);
    return host ? !!hostEnvs[host]?.installed : installed;
  };
  const viewed = viewing ? statuses[viewing] : undefined;

  return (
    <>
      <Group
        id="code-graph"
        title="Code graph (Graphify)"
        description="Builds an offline map of each project's symbols, calls and imports with Graphify (tree-sitter, no LLM, no API key). Claude Code, Antigravity and Mistral Vibe sessions get it as the graphify MCP server. Graphs are stored in Irgatos's app data, never inside the project; a connected machine builds its own projects on its own disk."
      >
        <Row label="Graphify" description={codeGraphEnvLine(env)}>
          {!installed || !env?.mcpPath ? (
            <SecondaryButton
              onClick={() => {
                setInstallError(null);
                run(installCodeGraph);
              }}
              disabled={!env?.uvPath || env.installing}
            >
              {env?.installing
                ? "Installing…"
                : installed
                  ? "Reinstall"
                  : "Install"}
            </SecondaryButton>
          ) : null}
        </Row>
        {machines.map((machine) => {
          const hostEnv = hostEnvs[machine.environmentId];
          const online = hostEnv?.hostState === "online";
          return (
            <Row
              key={machine.id}
              label={`Graphify · ${machine.name}`}
              description={codeGraphHostLine(hostEnv)}
            >
              {online && (!hostEnv.installed || !hostEnv.mcpPath) ? (
                <SecondaryButton
                  onClick={() =>
                    run(() => installCodeGraph(machine.environmentId))
                  }
                  disabled={hostEnv.installing}
                >
                  {hostEnv.installing
                    ? "Kuruluyor…"
                    : hostEnv.installed
                      ? "Yeniden kur"
                      : "Kur"}
                </SecondaryButton>
              ) : null}
            </Row>
          );
        })}
        <Row
          label="Code graph"
          description="Off: no builds, no MCP server, no hint for agents."
        >
          <Toggle
            label="Code graph"
            on={enabled}
            disabled={!settings}
            onChange={(on) => save({ enabled: on })}
          />
        </Row>
        <Row
          label="Otomatik güncelleme"
          description="Yalnızca senin oluşturduğun grafikleri arka planda bu aralıkla günceller."
        >
          <Segmented
            label="Code graph auto refresh"
            value={String(settings?.autoRefreshMinutes ?? 30)}
            options={CODE_GRAPH_REFRESH_PRESETS.map((preset) => ({
              value: String(preset.minutes),
              label: preset.label,
            }))}
            onChange={(value) => save({ autoRefreshMinutes: Number(value) })}
          />
        </Row>
        <Row
          label="Açık projeyi otomatik oluştur"
          description="Açık yerel projenin henüz grafiği yoksa ilk grafiğini de kendiliğinden oluşturur."
        >
          <Toggle
            label="Build the open project's graph automatically"
            on={!!settings?.autoBuildActive}
            disabled={!settings || settings.autoRefreshMinutes === 0}
            onChange={(on) => save({ autoBuildActive: on })}
          />
        </Row>
        {machines.length ? (
          <Row
            label="Uzak projeleri dahil et"
            description="Bağlı makinelerdeki oluşturulmuş grafikleri de aynı aralıkla, o makinede günceller."
          >
            <Toggle
              label="Include remote projects in auto refresh"
              on={settings?.includeRemote !== false}
              disabled={!settings || settings.autoRefreshMinutes === 0}
              onChange={(on) => save({ includeRemote: on })}
            />
          </Row>
        ) : null}
        {error || installError ? (
          <p className="px-4 pb-3 text-[12px] text-red-400/90">
            {error ?? installError}
          </p>
        ) : null}
      </Group>

      <Group
        id="code-graph-projects"
        title="Code graphs"
        description="Projects on this Mac and on connected machines."
      >
        {projects.length === 0 ? (
          <Row
            label="No projects"
            description="Open a project on this Mac or on a connected machine to build its graph."
          />
        ) : (
          projects.map((root) => {
            const status = statuses[root];
            const state = status?.state ?? "none";
            const canBuild =
              enabled &&
              installedFor(root) &&
              state !== "hostOffline" &&
              state !== "hostUnsupported";
            return (
              <Row
                key={root}
                label={
                  <span title={root}>
                    {codeGraphProjectLabel(root, machines)}
                  </span>
                }
                description={status ? codeGraphStatusLine(status) : "Checking…"}
              >
                {state === "building" ? (
                  <SecondaryButton
                    onClick={() => run(() => cancelCodeGraph(root))}
                  >
                    Stop
                  </SecondaryButton>
                ) : (
                  <SecondaryButton
                    onClick={() =>
                      run(() =>
                        buildCodeGraph(root, false).then(
                          notifyCodeGraphChanged,
                        ),
                      )
                    }
                    disabled={!canBuild}
                  >
                    {state === "ready" ? "Update" : "Build"}
                  </SecondaryButton>
                )}
                {state === "ready" || state === "error" ? (
                  <SecondaryButton
                    onClick={() =>
                      run(() =>
                        buildCodeGraph(root, true).then(notifyCodeGraphChanged),
                      )
                    }
                    disabled={!canBuild}
                    title="Re-scan every file, dropping code that was deleted"
                  >
                    Rebuild
                  </SecondaryButton>
                ) : null}
                {status?.hasHtml ? (
                  <SecondaryButton onClick={() => setViewing(root)}>
                    Open Graph
                  </SecondaryButton>
                ) : null}
                {state === "ready" || state === "error" || state === "building" ? (
                  <SecondaryButton
                    danger
                    onClick={() => void remove(root)}
                    disabled={state === "building"}
                  >
                    Remove
                  </SecondaryButton>
                ) : null}
              </Row>
            );
          })
        )}
      </Group>
      {viewed ? (
        <CodeGraphViewerModal
          status={viewed}
          onClose={() => setViewing(null)}
        />
      ) : null}
    </>
  );
}
