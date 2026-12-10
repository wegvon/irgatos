import type { AppWindow, WindowSelection } from "../model/appWindows";
import { X, Square } from "../../../shared/ui/icons";

export function AppWindowPicker({
  windows,
  active,
  onActive,
  onPick,
  loading,
  error,
}: {
  windows: AppWindow[];
  active: number;
  onActive: (index: number) => void;
  /** Read only unless the user chose control: the row button or ⌘Enter. */
  onPick: (window: AppWindow, allowControl: boolean) => void;
  loading: boolean;
  error: string;
}) {
  return (
    <div
      data-app-window-picker
      className="overflow-hidden rounded-lg border border-content/10 bg-background-base/95 backdrop-blur-xl"
    >
      <p className="px-3 py-1.5 text-[11px] text-content/50">
        Open applications · Enter shares view only, ⌘Enter shares with
        control
      </p>
      {loading ? (
        <p role="status" className="px-3 py-2 text-xs text-content/50">
          Reading open windows…
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="px-3 py-2 text-xs text-red-400">
          {error}. Check Computer Use in Settings → MCP.
        </p>
      ) : null}
      {!loading && !error && !windows.length ? (
        <p className="px-3 py-2 text-xs text-content/50">No matching windows</p>
      ) : null}
      <div
        role="listbox"
        aria-label="Open application windows"
        className="max-h-40 overflow-y-auto p-1"
      >
        {windows.map((window, index) => (
          <div
            key={`${window.pid}:${window.window_id}`}
            role="presentation"
            onMouseEnter={() => onActive(index)}
            className={`flex items-center gap-1 rounded-md pr-1 ${active === index ? "bg-selection" : ""}`}
          >
            <button
              type="button"
              role="option"
              aria-selected={active === index}
              title="Share view only"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onPick(window, false)}
              ref={(el) => {
                if (active === index)
                  el?.scrollIntoView?.({ block: "nearest" });
              }}
              className="flex min-w-0 flex-1 items-center gap-2 px-2 py-2 text-left text-xs text-content"
            >
              <span className="shrink-0 font-medium">{window.app_name}</span>
              <span className="truncate text-content/50">
                {window.title || "Untitled window"}
              </span>
            </button>
            <button
              type="button"
              tabIndex={-1}
              aria-label={`Share and allow control of ${window.app_name}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onPick(window, true)}
              className="shrink-0 rounded border border-accent/60 px-2 py-0.5 text-[11px] text-accent hover:bg-accent/10"
            >
              Share &amp; control
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

export function SharedAppWindow({
  selection,
  disabled,
  onControl,
  onRemove,
  onStop,
}: {
  selection: WindowSelection;
  disabled: boolean;
  onControl: (allowed: boolean) => void;
  onRemove: () => void;
  onStop?: () => void;
}) {
  return (
    <div
      data-shared-app-window
      className="flex flex-wrap items-center gap-2 border-b border-content/10 px-3 py-2 text-xs text-content"
    >
      <span className="min-w-0 flex-1 truncate" title={selection.window.title}>
        @{selection.window.app_name} ·{" "}
        {selection.window.title || "Untitled window"}
      </span>
      <div
        role="group"
        aria-label="Window access"
        data-window-access={selection.allowControl ? "control" : "view"}
        className="flex overflow-hidden rounded-full border border-content/15 text-[11px]"
      >
        <button
          type="button"
          aria-pressed={!selection.allowControl}
          disabled={disabled}
          onClick={() => onControl(false)}
          className={`px-2.5 py-1 ${selection.allowControl ? "text-content/60 hover:bg-content/5" : "bg-amber-500/15 font-medium text-amber-400"}`}
        >
          View only
        </button>
        <button
          type="button"
          aria-pressed={selection.allowControl}
          disabled={disabled}
          onClick={() => onControl(true)}
          className={`px-2.5 py-1 ${selection.allowControl ? "bg-accent font-medium text-on-accent" : "text-content/60 hover:bg-content/5"}`}
        >
          Allow control
        </button>
      </div>
      {selection.allowControl ? null : (
        <span className="basis-full text-[11px] text-amber-400">
          View only: the agent can see this window but cannot click or type.
        </span>
      )}
      {onStop ? (
        <button
          type="button"
          aria-label="Stop application control"
          onClick={onStop}
          className="flex items-center gap-1 rounded px-2 py-1 text-red-400 hover:bg-content/5"
        >
          <Square className="size-3" />
          Stop
        </button>
      ) : null}
      <button
        type="button"
        aria-label="Stop sharing window"
        disabled={disabled}
        onClick={onRemove}
        className="rounded p-1 hover:bg-content/5"
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
}
