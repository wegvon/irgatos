import { useRef, type Dispatch, type SetStateAction } from "react";
import {
  AiIdea,
  Check,
  CircleDashed,
  CursorMagicSelection,
  FilePlus,
  FolderPlus,
  Plus,
  Share,
} from "../../../../shared/ui/icons";
import { Popover } from "../../../../shared/ui/Popover";
import { DRAFT_COMMAND } from "../../model/draftCommand";
import { OPERATOR_COMMAND } from "../../model/operatorCommand";
import { ORCHESTRATOR_COMMAND } from "../../model/orchestratorCommand";
import { PLAN_COMMAND } from "../../model/plan";
import { HARNESS_TITLE, type HarnessId } from "../../model/session";
import { ModeCommandPill } from "../modeCommands";
import { ToolButton } from "./ComposerAction";

export type ComposerMode = "plan" | "operator" | "orchestrate" | "draft";

export type ComposerModes = Record<ComposerMode, boolean>;

/** The slash command each composer mode writes and clears. */
export const COMPOSER_MODE_COMMAND: Record<ComposerMode, string> = {
  plan: PLAN_COMMAND.name,
  operator: OPERATOR_COMMAND.name,
  orchestrate: ORCHESTRATOR_COMMAND.name,
  draft: DRAFT_COMMAND.name,
};

/** The `+` button and its popover: attach files or folders, pick a mode. */
export function ComposerPlusMenu({
  compact,
  open,
  onOpenChange,
  harness,
  remote,
  remoteAttachments,
  remotePlan,
  hideTopBar,
  draftAvailable,
  attachmentsSupported,
  foldersSupported,
  modes,
  onAttach,
  onAttachFolder,
  onToggleMode,
}: {
  compact: boolean;
  open: boolean;
  onOpenChange: Dispatch<SetStateAction<boolean>>;
  harness: HarnessId;
  remote: boolean;
  remoteAttachments: boolean;
  remotePlan: boolean;
  hideTopBar: boolean;
  draftAvailable: boolean;
  attachmentsSupported: boolean;
  foldersSupported: boolean;
  modes: ComposerModes;
  onAttach: () => void;
  onAttachFolder: () => void;
  onToggleMode: (mode: ComposerMode) => void;
}) {
  const plusRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={plusRef} className={compact ? "hidden" : "relative shrink-0"}>
      <ToolButton
        label="Add files or choose a mode"
        active={open}
        onClick={() => onOpenChange((value) => !value)}
      >
        <Plus className="size-3.5" strokeWidth={1.5} />
      </ToolButton>
      {open ? (
        <Popover
          anchor={plusRef}
          side="top"
          align="start"
          width={250}
          onDismiss={() => onOpenChange(false)}
          data-composer-plus
          className="p-1.5"
        >
          <p className="px-2 pb-1 pt-0.5 text-[10px] font-medium uppercase tracking-wide text-content/40">
            Add to message
          </p>
          <button
            type="button"
            disabled={!attachmentsSupported}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              onOpenChange(false);
              onAttach();
            }}
            className="flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left text-content hover:bg-content/10 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <FilePlus className="mt-0.5 size-4 shrink-0" />
            <span className="min-w-0">
              <span className="block text-[13px]">Upload file</span>
              <span className="block truncate whitespace-nowrap text-[11px] leading-4 text-content/45">
                {attachmentsSupported
                  ? "Attach files or images"
                  : remote && !remoteAttachments
                    ? "Update this machine’s host to attach files"
                    : `${HARNESS_TITLE[harness]} does not support attachments`}
              </span>
            </span>
          </button>
          {!remote ? (
            <button
              type="button"
              disabled={!foldersSupported}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                onOpenChange(false);
                onAttachFolder();
              }}
              className="flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left text-content hover:bg-content/10 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <FolderPlus className="mt-0.5 size-4 shrink-0" />
              <span className="min-w-0">
                <span className="block text-[13px]">Attach folder…</span>
                <span className="block truncate whitespace-nowrap text-[11px] leading-4 text-content/45">
                  {foldersSupported
                    ? "Point the agent at a folder"
                    : `${HARNESS_TITLE[harness]} does not support attachments`}
                </span>
              </span>
            </button>
          ) : null}
          {!remote || remotePlan ? (
            <button
              type="button"
              aria-pressed={modes.plan}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onToggleMode("plan")}
              className="flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left text-content hover:bg-content/10"
            >
              <AiIdea className="mt-0.5 size-4 shrink-0 text-yellow-300/80" />
              <span className="min-w-0 flex-1">
                <span className="block text-[13px]">Plan mode</span>
                <span className="block truncate whitespace-nowrap text-[11px] leading-4 text-content/45">
                  Review a plan before building
                </span>
              </span>
              {modes.plan ? (
                <Check className="mt-0.5 size-3.5 shrink-0 text-accent" />
              ) : null}
            </button>
          ) : null}
          {!remote ? (
            <button
              type="button"
              aria-pressed={modes.operator}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onToggleMode("operator")}
              className="flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left text-content hover:bg-content/10"
            >
              <CursorMagicSelection className="mt-0.5 size-4 shrink-0 text-sky-300/80" />
              <span className="min-w-0 flex-1">
                <span className="block text-[13px]">Operator</span>
                <span className="block truncate whitespace-nowrap text-[11px] leading-4 text-content/45">
                  Give this thread access to Irgatos
                </span>
              </span>
              {modes.operator ? (
                <Check className="mt-0.5 size-3.5 shrink-0 text-sky-300/80" />
              ) : null}
            </button>
          ) : null}
          {!remote && !hideTopBar && (
            <button
              type="button"
              aria-pressed={modes.orchestrate}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onToggleMode("orchestrate")}
              className="flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left text-content hover:bg-content/10"
            >
              <Share className="mt-0.5 size-4 shrink-0 text-fuchsia-300/65" />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className="text-[13px]">Orchestrator</span>
                  <span className="rounded-full bg-fuchsia-300/10 px-1.5 py-0.5 text-[9px] font-medium leading-none tracking-wide text-fuchsia-200/55 mb-px">
                    v1
                  </span>
                </span>
                <span className="block truncate whitespace-nowrap text-[11px] leading-4 text-content/45">
                  Plan and coordinate agent work
                </span>
              </span>
              {modes.orchestrate && (
                <Check className="mt-0.5 size-3.5 shrink-0 text-fuchsia-300/80" />
              )}
            </button>
          )}
          {draftAvailable ? (
            <button
              type="button"
              aria-pressed={modes.draft}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onToggleMode("draft")}
              className="flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left text-content hover:bg-content/10"
            >
              <CircleDashed className="mt-0.5 size-4 shrink-0 text-content/60" />
              <span className="min-w-0 flex-1">
                <span className="block text-[13px]">Draft</span>
                <span className="block truncate whitespace-nowrap text-[11px] leading-4 text-content/45">
                  Save this message without starting the agent
                </span>
              </span>
              {modes.draft ? (
                <Check className="mt-0.5 size-3.5 shrink-0 text-accent" />
              ) : null}
            </button>
          ) : null}
        </Popover>
      ) : null}
    </div>
  );
}

const PILL_ORDER: ComposerMode[] = ["operator", "orchestrate", "plan", "draft"];

/** One removable pill per active mode, beside the `+` button. */
export function ComposerModePills({
  compact,
  modes,
  onClear,
}: {
  compact: boolean;
  modes: ComposerModes;
  onClear: (mode: ComposerMode) => void;
}) {
  if (compact) return null;
  return (
    <>
      {PILL_ORDER.map((mode) =>
        modes[mode] ? (
          <ModeCommandPill
            key={mode}
            name={COMPOSER_MODE_COMMAND[mode]}
            onClear={() => onClear(mode)}
          />
        ) : null,
      )}
    </>
  );
}
