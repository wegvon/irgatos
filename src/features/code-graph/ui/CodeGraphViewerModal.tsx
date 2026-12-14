import { useEffect, useState } from "react";
import { projectName } from "../../../shared/lib/paths";
import { ExternalLink, RefreshCw } from "../../../shared/ui/icons";
import { Modal } from "../../../shared/ui/Modal";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import { htmlArtifactUrl } from "../../artifacts/artifacts";
import {
  buildCodeGraph,
  codeGraphFrameId,
  codeGraphHost,
  codeGraphStatusLine,
  openCodeGraphInBrowser,
  prepareCodeGraphView,
  type CodeGraphStatus,
} from "../model/codeGraph";

/**
 * Whether the frame can load: a graph on a machine is first copied into the
 * local viewer cache, again whenever it is rebuilt. Null while copying.
 */
function useViewReady(status: CodeGraphStatus) {
  const remote = !!codeGraphHost(status.root);
  const wanted = remote && status.hasHtml && !status.htmlTooLarge;
  const [ready, setReady] = useState<{
    key: string;
    error: string | null;
  } | null>(null);
  const key = `${status.root}\n${status.updatedAt ?? 0}`;
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    prepareCodeGraphView(status.root).then(
      () => live && setReady({ key, error: null }),
      (reason: unknown) =>
        live &&
        setReady({
          key,
          error: reason instanceof Error ? reason.message : String(reason),
        }),
    );
    return () => {
      live = false;
    };
  }, [wanted, key, status.root]);
  if (!wanted) return { loaded: true, error: null };
  return ready?.key === key
    ? { loaded: !ready.error, error: ready.error }
    : { loaded: false, error: null };
}

/**
 * A project's interactive `graph.html`, served by the app's sandboxed HTML
 * scheme: it runs its own scripts but cannot reach the app or fetch data.
 * A machine's graph is shown from a local copy of its `graph.html`.
 */
export function CodeGraphViewerModal({
  status,
  onClose,
}: {
  status: CodeGraphStatus;
  onClose: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const run = (action: () => Promise<void>) => {
    setError(null);
    action().catch((reason: unknown) =>
      setError(reason instanceof Error ? reason.message : String(reason)),
    );
  };
  const building = status.state === "building";
  const view = useViewReady(status);
  return (
    <Modal
      onClose={onClose}
      title={`Code graph · ${projectName(status.root)}`}
      description={codeGraphStatusLine(status)}
      size="lg"
      className="h-[min(760px,calc(100dvh-80px))]"
    >
      <div className="flex h-full min-h-[420px] flex-col gap-2 px-4 pb-4 pt-2">
        <div className="flex items-center gap-2">
          <SecondaryButton
            onClick={() => run(() => buildCodeGraph(status.root, false))}
            disabled={building}
          >
            <RefreshCw
              className={`size-3.5 ${building ? "animate-spin" : ""}`}
              strokeWidth={1.75}
            />
            {building ? "Updating…" : "Refresh"}
          </SecondaryButton>
          <SecondaryButton
            onClick={() => run(() => openCodeGraphInBrowser(status.root))}
            disabled={!status.hasHtml}
          >
            <ExternalLink className="size-3.5" strokeWidth={1.75} />
            Open in Browser
          </SecondaryButton>
          {error ? (
            <span className="truncate text-[12px] text-red-400">{error}</span>
          ) : null}
        </div>
        {status.htmlTooLarge ? (
          <p className="grid flex-1 place-items-center text-[12px] text-content/45">
            This graph is too large to show here. Use Open in Browser.
          </p>
        ) : view.error ? (
          <p className="grid flex-1 place-items-center text-[12px] text-red-400">
            {view.error}
          </p>
        ) : status.hasHtml && status.graphId && !view.loaded ? (
          <p className="grid flex-1 place-items-center text-[12px] text-content/45">
            Loading the graph from its machine…
          </p>
        ) : status.hasHtml && status.graphId ? (
          <iframe
            key={status.updatedAt ?? 0}
            src={`${htmlArtifactUrl(codeGraphFrameId(status.graphId))}?v=${status.updatedAt ?? 0}`}
            title={`Code graph of ${projectName(status.root)}`}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            className="min-h-0 w-full flex-1 rounded-lg border border-content/10 bg-white"
          />
        ) : (
          <p className="grid flex-1 place-items-center text-[12px] text-content/45">
            {building
              ? "Building the graph…"
              : "No graph yet. Refresh to build it."}
          </p>
        )}
      </div>
    </Modal>
  );
}
