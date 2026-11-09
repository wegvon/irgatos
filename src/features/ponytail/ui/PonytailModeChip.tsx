import { useSyncExternalStore } from "react";
import { Zap } from "../../../shared/ui/icons";
import { playCue } from "../../settings/model/sounds";
import {
  loadPonytailState,
  ponytailChatOverride,
  ponytailEnabledFor,
  ponytailLevelFor,
  subscribePonytailState,
  togglePonytailMode,
} from "../model/ponytailMode";
import type { PonytailLevel } from "../model/ponytailRules";

export type PonytailChipSession = { id: string };

export function usePonytailState() {
  return useSyncExternalStore(
    subscribePonytailState,
    loadPonytailState,
    loadPonytailState,
  );
}

function chipTitle(
  on: boolean,
  level: PonytailLevel,
  chatOnly: boolean,
): string {
  if (on && chatOnly)
    return `Ponytail mode (${level}) is on for this chat. Click to turn it off everywhere.`;
  if (on)
    return `Ponytail mode (${level}) is on: agents make the smallest complete change and note what they skipped. Click to turn it off.`;
  if (chatOnly)
    return "Ponytail mode is off for this chat. Click to turn it on everywhere.";
  return "Turn on Ponytail mode: agents make the smallest complete change and end with what they skipped and any risk.";
}

/** The status bar switch for Ponytail mode. */
export function PonytailModeChip({
  session,
  variant = "footer",
}: {
  session?: PonytailChipSession;
  variant?: "footer" | "composer";
}) {
  const state = usePonytailState();
  const on = ponytailEnabledFor(session?.id, state);
  const level = ponytailLevelFor(session?.id, state);
  const chatOnly = ponytailChatOverride(session?.id, state) !== undefined;
  if (!state.showInStatusBar) return null;

  return (
    <button
      type="button"
      data-ponytail-mode={on ? level : "off"}
      aria-label="Ponytail mode"
      aria-pressed={on}
      title={chipTitle(on, level, chatOnly)}
      onClick={() => {
        togglePonytailMode(session?.id);
        playCue("switch");
      }}
      className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 hover:bg-content/10 ${
        variant === "composer" ? "h-6.5 text-[12px]" : "h-5"
      } ${on ? "text-accent" : "text-content/40 hover:text-content"}`}
    >
      <Zap className="size-3.5" strokeWidth={1.75} aria-hidden />
      <span>
        {chatOnly
          ? on
            ? `Ponytail · ${level}`
            : "Ponytail paused"
          : "Ponytail"}
      </span>
    </button>
  );
}
