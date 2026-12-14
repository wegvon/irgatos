import { useState } from "react";
import { projectName } from "../../../shared/lib/paths";
import { ExternalLink, RefreshCw } from "../../../shared/ui/icons";
import { Modal } from "../../../shared/ui/Modal";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import { htmlArtifactUrl } from "../../artifacts/artifacts";
import {
  buildCodeGraph,
  codeGraphFrameId,
  codeGraphStatusLine,
  openCodeGraphInBrowser,
  type CodeGraphStatus,
} from "../model/codeGraph";

/**
 * A project's interactive `graph.html`, served by the app's sandboxed HTML
 * scheme: it runs its own scripts but cannot reach the app or fetch data.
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
