import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { DeployRequest } from "../model/deployRequest";
import { deployInstructions, registerRemoteDeploy, type RemoteDeployContext } from "../model/remoteDeploy";
import { browserInstructions } from "../model/remoteBrowser";
import type { RemoteProject } from "../model/remoteProjects";
import {
  BEFORE_TURN_TIMEOUT_MS,
  pullRemoteBeforeTurn,
  syncRemoteProject,
  withTimeout,
  type SyncSummary,
} from "../model/remoteSync";
import { DeployRequestCards } from "./DeployRequestCards";

/**
 * Keeps a remote chat's project in step with the Mac and hosts its deploy
 * cards. Every step is best effort: a slow or failing sync never blocks or
 * breaks the chat.
 */
export function useRemoteSessionSync({
  shellId,
  machineId,
  remote,
  hostSessionId,
  busy,
  deployRequests,
}: {
  shellId: string;
  machineId: string;
  remote: RemoteProject;
  hostSessionId: string | undefined;
  busy: boolean;
  deployRequests: readonly DeployRequest[] | undefined;
}) {
  const [notice, setNotice] = useState<SyncSummary>();
  const context = useMemo<RemoteDeployContext | undefined>(
    () => (hostSessionId ? { machineId, hostSessionId, remote } : undefined),
    // The remote project's key identifies it; the object is re-read per render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [machineId, hostSessionId, remote.key],
  );
  useEffect(() => (context ? registerRemoteDeploy(shellId, context) : undefined), [shellId, context]);

  // Remote → Mac when a turn ends.
  const wasBusy = useRef(busy);
  useEffect(() => {
    const ended = wasBusy.current && !busy;
    wasBusy.current = busy;
    if (!ended) return;
    let alive = true;
    syncRemoteProject(machineId, remote, { auto: true }).then(
      (summary) => {
        if (alive && summary && (summary.tone !== "done" || /fast-forwarded|Pushed/.test(summary.text)))
          setNotice(summary);
      },
      (error: unknown) => {
        // Hosts without `projects.gitSync` and folders without Git stay quiet.
        const text = String(error instanceof Error ? error.message : error).replace(/^Error: /, "");
        if (alive && !/unsupported|unknown method|not a git repository/i.test(text))
          setNotice({ tone: "warn", text: `Auto-sync did not finish: ${text}` });
      },
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, machineId, remote.key]);

  // Good news fades; a problem stays until dismissed.
  useEffect(() => {
    if (notice?.tone !== "done") return;
    const timer = setTimeout(() => setNotice(undefined), 8000);
    return () => clearTimeout(timer);
  }, [notice]);

  /** Mac → remote before a turn: a quick fast-forward of the remote copy. */
  const beforeTurn = () => pullRemoteBeforeTurn(machineId, remote);

  /** First-turn context telling the agent how to ask for a Mac deploy and use the Mac's Browser. */
  const deployContext = async (sessionId: string) => {
    const parts = await Promise.all([
      withTimeout(deployInstructions(machineId, remote, sessionId), BEFORE_TURN_TIMEOUT_MS).catch(
        () => undefined,
      ),
      withTimeout(browserInstructions(machineId, sessionId), BEFORE_TURN_TIMEOUT_MS).catch(
        () => undefined,
      ),
    ]);
    return parts.filter(Boolean).join("\n\n") || undefined;
  };

  const element: ReactNode = (
    <>
      {notice ? (
        <div
          role="status"
          className={`flex shrink-0 items-start gap-3 border-b border-stroke px-4 py-1.5 text-[12px] ${
            notice.tone === "done" ? "text-content/60" : "text-amber-300/90"
          }`}
        >
          <span className="min-w-0 flex-1">Sync: {notice.text}</span>
          <button
            type="button"
            className="shrink-0 rounded-md px-2 text-content/60 hover:bg-content/8 hover:text-content"
            onClick={() => setNotice(undefined)}
          >
            Dismiss
          </button>
        </div>
      ) : null}
      <DeployRequestCards context={context} requests={deployRequests} />
    </>
  );

  return { beforeTurn, deployContext, element };
}
