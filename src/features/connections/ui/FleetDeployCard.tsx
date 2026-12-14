import { useState } from "react";
import { DEPLOY_TARGET_LABELS, type DeployRequest } from "../model/deployRequest";
import { decideRemoteDeploy } from "../model/remoteDeploy";

/** A remote agent's deploy request in Fleet: one click to run it on the Mac. */
export function FleetDeployCard({ sessionId, request }: { sessionId: string; request: DeployRequest }) {
  const [state, setState] = useState<{ text: string; error?: boolean }>();
  const decide = (decision: "deploy" | "deny") => {
    setState({ text: decision === "deploy" ? "Deploying on Mac…" : "Denying…" });
    decideRemoteDeploy(sessionId, request, decision).then(
      (result) => setState({ text: result.status === "succeeded" ? "Deployed" : result.status === "denied" ? "Denied" : `Deploy ${result.status}`, error: result.status === "failed" }),
      (reason: unknown) => setState({ text: String(reason instanceof Error ? reason.message : reason), error: true }),
    );
  };
  return (
    <div data-fleet-request="deploy" className="flex flex-wrap items-center gap-2 border-t border-stroke px-3 py-1.5 text-[11.5px]">
      <span className="mr-auto min-w-0 truncate text-content/75">
        {DEPLOY_TARGET_LABELS[request.target]} deploy · {request.branch ?? "detached"} @ {request.commit?.slice(0, 7) ?? "?"}
        {request.note ? ` · “${request.note}”` : ""}
      </span>
      {state ? (
        <span role={state.error ? "alert" : "status"} className={state.error ? "text-red-400/90" : "text-content/55"}>
          {state.text}
        </span>
      ) : (
        <>
          <button type="button" onClick={() => decide("deny")} className="rounded px-2 py-0.5 text-content/60 hover:bg-content/10 hover:text-content">
            Deny
          </button>
          <button type="button" onClick={() => decide("deploy")} className="rounded bg-selection px-2 py-0.5 font-medium hover:bg-selection-hover">
            Deploy on Mac
          </button>
        </>
      )}
    </div>
  );
}
