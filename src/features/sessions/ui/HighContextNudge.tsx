import { useState } from "react";
import { X } from "../../../shared/ui/icons";
import {
  dismissContextNudge,
  freshChatPrompt,
  highContextMessage,
  shouldShowContextNudge,
} from "../model/contextDiet";
import type { ContextUsage } from "../model/contextUsage";

/**
 * Calm notice above the composer once an idle chat gets long: offers a
 * summary to carry into a new chat, so the next turns cost less quota.
 */
export function HighContextNudge({
  sessionId,
  usage,
  busy,
  buildRecap,
}: {
  sessionId: string;
  usage: ContextUsage | undefined;
  busy: boolean;
  /** Built on click only: the recap walks the whole transcript. */
  buildRecap: () => string;
}) {
  const [hidden, setHidden] = useState(false);
  const [copied, setCopied] = useState<"yes" | "failed" | null>(null);
  if (hidden || !usage || !shouldShowContextNudge({ sessionId, usage, busy })) {
    return null;
  }

  const dismiss = () => {
    dismissContextNudge(sessionId);
    setHidden(true);
  };
  const copySummary = async () => {
    try {
      await navigator.clipboard.writeText(freshChatPrompt(buildRecap()));
      setCopied("yes");
    } catch {
      // Missing Clipboard API, a denied write or a recap that threw.
      setCopied("failed");
    }
  };
  const detail =
    copied === "yes"
      ? "Summary copied — open a new chat and paste it"
      : copied === "failed"
        ? "Could not copy the summary"
        : highContextMessage(usage);

  return (
    <div className="px-2 text-content/55" data-high-context-nudge>
      <div className="relative z-0 flex h-8 items-center gap-2 rounded-t-[10px] border border-b-0 border-sky-400/20 bg-sky-400/8 px-2 text-[12px]">
        <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-sky-400" />
        <span
          className="min-w-0 flex-1 truncate"
          title={detail}
          role="status"
        >
          {detail}
        </span>
        {copied === "yes" ? null : (
          <button
            type="button"
            onClick={() => void copySummary()}
            title="Copy a short summary of this chat to start a new one"
            className="flex h-6 shrink-0 items-center rounded-md bg-content/8 px-2 text-content/85 hover:bg-content/14 hover:text-content"
          >
            Start fresh with summary
          </button>
        )}
        <button
          type="button"
          title="Dismiss"
          aria-label="Dismiss"
          onClick={dismiss}
          className="grid size-6 shrink-0 place-items-center rounded-md hover:bg-content/10 hover:text-content"
        >
          <X className="size-3.5" />
        </button>
      </div>
    </div>
  );
}
