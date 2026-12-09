import { useMemo, useState, useSyncExternalStore } from "react";
import {
  irgatLook,
  irgatsSnapshot,
  listIrgats,
  subscribeIrgats,
} from "../../irgats/model/irgat";
import {
  irgatPrompt,
  sendToBoard,
  sendToIdeas,
  sendToNotes,
  sendToTasks,
  type FeedBrief,
} from "../model/feedBridges";

/** Starts a chat of an Irgat with a first message, and opens it. */
export type AskIrgat = (
  irgatId: string,
  title: string,
  prompt: string,
) => Promise<void>;

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * One-click ways to take a post or repository further: an idea, an Irgat
 * chat, a board card, an Irgat's task or a note. Each says what it did in
 * `onNotice`.
 */
export function FeedBridgeActions({
  brief,
  onAskIrgat,
  onNotice,
}: {
  brief: FeedBrief;
  onAskIrgat?: AskIrgat;
  onNotice: (text: string) => void;
}) {
  const snap = useSyncExternalStore(subscribeIrgats, irgatsSnapshot);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const irgats = useMemo(() => listIrgats(), [snap]);
  /** Which action is waiting for an Irgat to be picked. */
  const [picking, setPicking] = useState<"irgat" | "task" | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (work: () => Promise<string>) => {
    setBusy(true);
    try {
      onNotice(await work());
    } catch (err: unknown) {
      onNotice(`Could not do that: ${message(err)}`);
    } finally {
      setBusy(false);
      setPicking(null);
    }
  };

  const nameOf = (id: string) => {
    const irgat = irgats.find((i) => i.id === id);
    return irgat ? irgatLook(irgat).name : "the Irgat";
  };

  const pick = (irgatId: string) => {
    if (!irgatId) return;
    if (picking === "irgat" && onAskIrgat)
      void run(async () => {
        await onAskIrgat(irgatId, brief.title, irgatPrompt(brief));
        return `Opened a chat with ${nameOf(irgatId)}.`;
      });
    else if (picking === "task")
      void run(async () => {
        await sendToTasks(irgatId, brief);
        return `Added to ${nameOf(irgatId)}'s tasks.`;
      });
  };

  const button =
    "rounded px-1.5 py-0.5 text-[11px] text-content/55 hover:bg-content/5 hover:text-content disabled:opacity-40";

  return (
    <div
      className="flex flex-wrap items-center gap-0.5"
      onClick={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        className={button}
        disabled={busy}
        title="Save as a card in Ideas"
        onClick={() =>
          void run(async () => `Added to ${await sendToIdeas(brief)} in Ideas.`)
        }
      >
        → Ideas
      </button>
      {onAskIrgat && irgats.length ? (
        <button
          type="button"
          className={button}
          disabled={busy}
          aria-pressed={picking === "irgat"}
          title="Talk it over with an Irgat in a new chat"
          onClick={() => setPicking((p) => (p === "irgat" ? null : "irgat"))}
        >
          → Irgat
        </button>
      ) : null}
      <button
        type="button"
        className={button}
        disabled={busy}
        title="Add a card to the General board"
        onClick={() =>
          void run(async () => `Added to the ${await sendToBoard(brief)} board.`)
        }
      >
        + Board
      </button>
      {irgats.length ? (
        <button
          type="button"
          className={button}
          disabled={busy}
          aria-pressed={picking === "task"}
          title="Give it to an Irgat as a task"
          onClick={() => setPicking((p) => (p === "task" ? null : "task"))}
        >
          + Task
        </button>
      ) : null}
      <button
        type="button"
        className={button}
        disabled={busy}
        title="Save as a note"
        onClick={() =>
          void run(async () => {
            await sendToNotes(brief);
            return "Saved as a note.";
          })
        }
      >
        + Note
      </button>
      {picking ? (
        <select
          autoFocus
          defaultValue=""
          disabled={busy}
          aria-label={picking === "irgat" ? "Irgat to talk to" : "Irgat for the task"}
          onChange={(event) => pick(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") setPicking(null);
          }}
          className="rounded-md border border-stroke bg-transparent px-1.5 py-0.5 text-[11px] text-content"
        >
          <option value="" disabled>
            Choose an Irgat…
          </option>
          {irgats.map((irgat) => (
            <option key={irgat.id} value={irgat.id}>
              {irgatLook(irgat).name}
            </option>
          ))}
        </select>
      ) : null}
    </div>
  );
}
