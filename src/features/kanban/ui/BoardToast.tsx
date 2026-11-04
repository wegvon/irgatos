import { IS_MAC } from "../../../platform/tauri/platform";
import { LAYER } from "../../../shared/lib/layers";
import { Undo2, X } from "../../../shared/ui/icons";

export type NoticeInput =
  | { kind: "undo"; text: string; undo: () => void }
  | { kind: "error"; text: string };
export type Notice = NoticeInput & { id: number };

/** How long an Undo stays offered. */
export const UNDO_MS = 8000;

export function BoardToast({
  notice,
  onUndo,
  onDismiss,
}: {
  notice: Notice | null;
  onUndo: () => void;
  onDismiss: () => void;
}) {
  return (
    <div
      role="status"
      className="pointer-events-none absolute inset-x-0 bottom-4 flex justify-center px-4"
      style={{ zIndex: LAYER.toast }}
    >
      {notice ? (
        <div
          key={notice.id}
          data-kanban-toast={notice.kind}
          className={`pointer-events-auto flex max-w-md items-center gap-3 rounded-xl border bg-background-base px-3 py-2 text-[12px] shadow-xl shadow-black/30 ${
            notice.kind === "error" ? "border-red-400/30 text-red-300" : "border-content/12 text-content/85"
          }`}
        >
          <span className="min-w-0 truncate">{notice.text}</span>
          {notice.kind === "undo" ? (
            <button
              type="button"
              onClick={onUndo}
              className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 font-medium text-accent hover:bg-accent/10"
            >
              <Undo2 className="size-3" strokeWidth={2} />
              Undo
              <kbd className="ml-1 font-sans text-[10.5px] font-normal text-content/40">
                {IS_MAC ? "⌘Z" : "Ctrl+Z"}
              </kbd>
            </button>
          ) : null}
          <button
            type="button"
            aria-label="Dismiss"
            onClick={onDismiss}
            className="grid size-5 shrink-0 place-items-center rounded text-content/40 hover:bg-content/10 hover:text-content"
          >
            <X className="size-3" strokeWidth={1.75} />
          </button>
        </div>
      ) : null}
    </div>
  );
}
