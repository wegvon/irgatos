/** Stands in for a chat that is already open in a panel of its own. */
export function ChatInPanelNotice({ onShow }: { onShow: () => void }) {
  return (
    <div className="grid min-h-0 flex-1 place-items-center p-6 text-center text-[13px] text-content/55">
      <div className="flex flex-col items-center gap-2">
        <span>This chat is open in its own panel.</span>
        <button
          type="button"
          onClick={onShow}
          className="rounded-md px-2 py-1 text-content hover:bg-content/10"
        >
          Show panel
        </button>
      </div>
    </div>
  );
}

/** Stands in for a chat already in front in the main area. */
export function DockedElsewhereNotice() {
  return (
    <div className="grid min-h-0 flex-1 place-items-center p-6 text-center text-[12px] text-content/50">
      Open in the main area right now.
    </div>
  );
}
