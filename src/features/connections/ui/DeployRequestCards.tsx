import { useEffect, useState } from "react";
import { cancelDeployOnMac, deployCommand, type DeployConfig } from "../model/deployConfig";
import {
  DEPLOY_TARGET_LABELS,
  deployFinished,
  type DeployRequest,
} from "../model/deployRequest";
import {
  approveRemoteDeploy,
  denyRemoteDeploy,
  deployInFlight,
  type DeployProgress,
  type RemoteDeployContext,
} from "../model/remoteDeploy";
import { remoteGitStatus, linkedConfig } from "../model/remoteSync";

const STATUS_TEXT: Record<DeployRequest["status"], string> = {
  pending_approval: "Waiting for you",
  syncing: "Syncing…",
  running: "Running on Mac…",
  succeeded: "Succeeded",
  failed: "Failed",
  denied: "Denied",
};

/** How long a finished request stays on screen. */
const SHOW_FINISHED_MS = 30 * 60_000;

/** An agent's Mac deploy requests: what would run, and one click to run or deny it. */
export function DeployRequestCards({
  context,
  requests,
}: {
  context: RemoteDeployContext | undefined;
  requests: readonly DeployRequest[] | undefined;
}) {
  const [config, setConfig] = useState<DeployConfig>();
  const [progress, setProgress] = useState<Record<string, DeployProgress>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const shown = (requests ?? []).filter(
    (request) => !deployFinished(request.status) || Date.now() - request.updatedAt < SHOW_FINISHED_MS,
  );
  const machineId = context?.machineId;
  const remote = context?.remote;
  const any = shown.length > 0;

  useEffect(() => {
    if (!any || !machineId || !remote) return;
    let alive = true;
    remoteGitStatus(machineId, remote.projectId)
      .then((status) => linkedConfig(remote, status.remoteUrl))
      .then(
        ({ config }) => alive && setConfig(config),
        () => undefined,
      );
    return () => {
      alive = false;
    };
    // The remote project's key identifies it; the object is re-read per render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [any, machineId, remote?.key]);

  if (!shown.length || !context) return null;

  const fail = (id: string) => (reason: unknown) =>
    setErrors((current) => ({ ...current, [id]: String(reason instanceof Error ? reason.message : reason) }));

  return (
    <div className="flex shrink-0 flex-col gap-2 border-b border-stroke px-4 py-2">
      {shown.map((request) => {
        const command = config ? deployCommand(config, request.target) : undefined;
        const live = progress[request.id];
        const output = live?.output ?? request.output;
        const pending = request.status === "pending_approval" && !deployInFlight(request.id);
        return (
          <div key={request.id} className="flex flex-col gap-1.5 rounded-lg border border-content/12 bg-content/3 p-2.5 text-[12px]">
            <div className="flex items-center gap-2">
              <span className="font-medium text-content">{DEPLOY_TARGET_LABELS[request.target]} deploy</span>
              <span className="truncate font-mono text-[11px] text-content/55">
                {request.branch ?? "detached"} @ {request.commit?.slice(0, 7) ?? "?"}
                {request.dirty ? " · uncommitted changes not included" : ""}
              </span>
              <span
                className={`ml-auto shrink-0 text-[11px] ${
                  request.status === "succeeded"
                    ? "text-emerald-400/90"
                    : request.status === "failed"
                      ? "text-red-400/90"
                      : "text-content/55"
                }`}
              >
                {live && !deployFinished(request.status) ? (live.stage === "syncing" ? "Syncing…" : "Running on Mac…") : STATUS_TEXT[request.status]}
              </span>
            </div>
            {request.note ? <p className="text-content/70">“{request.note}”</p> : null}
            <p className="break-all font-mono text-[11px] text-content/60">
              {command ? `$ ${command}` : config ? "No Mac command is set for this target (Deploy & Sync…)." : "Looking up the Mac command…"}
            </p>
            {request.urls?.length ? (
              <div className="flex flex-col">
                {request.urls.map((url) => (
                  <a key={url} href={url} target="_blank" rel="noreferrer" className="break-all text-[11.5px] text-sky-400 hover:underline">
                    {url}
                  </a>
                ))}
              </div>
            ) : null}
            {errors[request.id] ? (
              <p role="alert" className="text-red-400/90">{errors[request.id]}</p>
            ) : null}
            {output ? (
              <div>
                <button
                  type="button"
                  onClick={() => setOpen((current) => ({ ...current, [request.id]: !current[request.id] }))}
                  className="text-[11px] text-content/55 hover:text-content"
                >
                  {open[request.id] ? "Hide output" : "Show output"}
                </button>
                {open[request.id] ? (
                  <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-black/20 p-2 font-mono text-[11px] text-content/75">
                    {output}
                  </pre>
                ) : null}
              </div>
            ) : null}
            {live?.runId && !deployFinished(request.status) ? (
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => void cancelDeployOnMac(live.runId!).catch(fail(request.id))}
                  className="rounded-md px-3 py-1 text-content/70 hover:bg-content/8 hover:text-content"
                >
                  Cancel on Mac
                </button>
              </div>
            ) : null}
            {pending ? (
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => void denyRemoteDeploy(context, request.id).catch(fail(request.id))}
                  className="rounded-md px-3 py-1 text-content/70 hover:bg-content/8 hover:text-content"
                >
                  Deny
                </button>
                <button
                  type="button"
                  disabled={!command}
                  onClick={() => {
                    setProgress((current) => ({ ...current, [request.id]: { stage: "syncing" } }));
                    void approveRemoteDeploy(context, request, (next) =>
                      setProgress((current) => ({ ...current, [request.id]: next })),
                    ).catch(fail(request.id));
                  }}
                  className="rounded-md bg-selection px-3 py-1 font-medium hover:bg-selection-hover disabled:opacity-40"
                >
                  Deploy on Mac
                </button>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
