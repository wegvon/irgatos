import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  AppWindow,
  ChevronDown,
  ChevronUp,
  LoaderCircle,
  X,
} from "../../../shared/ui/icons";
import {
  ISLAND_CHANGED,
  islandAge,
  saveIslandEnabled,
  type IslandAction,
  type IslandItem,
  type IslandView,
} from "../model/island";

const EMPTY: IslandView = { needsYou: 0, working: 0, finished: 0, items: [] };

/** Clear room around the card, for its shadow. */
const MARGIN = 14;

function Dot({ kind }: { kind: IslandItem["bucket"] }) {
  if (kind === "working")
    return (
      <LoaderCircle
        aria-hidden
        className="size-3 shrink-0 animate-spin text-accent"
        strokeWidth={2}
      />
    );
  return (
    <span
      aria-hidden
      className={`size-2 shrink-0 rounded-full ${
        kind === "needsYou" ? "bg-amber-500" : "bg-emerald-500"
      }`}
    />
  );
}

function Count({
  kind,
  value,
  label,
}: {
  kind: IslandItem["bucket"];
  value: number;
  label: string;
}) {
  return (
    <span className="flex items-center gap-1.5 whitespace-nowrap">
      <Dot kind={kind} />
      <span className="text-[13px] font-semibold tabular-nums text-content">
        {value}
      </span>
      <span className="text-[11px] text-content/60">{label}</span>
    </span>
  );
}

function Pill({
  children,
  primary,
  disabled,
  onClick,
}: {
  children: React.ReactNode;
  primary?: boolean;
  disabled?: boolean;
  onClick(): void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`rounded-full px-3 py-1 text-[11px] font-medium disabled:opacity-40 ${
        primary
          ? "bg-content text-background-base hover:opacity-85"
          : "bg-content/[0.07] text-content/80 hover:bg-content/[0.13]"
      }`}
    >
      {children}
    </button>
  );
}

function Row({
  item,
  now,
  sent,
  act,
}: {
  item: IslandItem;
  now: number;
  /** An answer is on its way: its buttons wait for the next view. */
  sent: boolean;
  act(action: IslandAction): void;
}) {
  const { sessionId, request } = item;
  const open = () => act({ kind: "open", sessionId });
  return (
    <li className="px-3 py-2">
      <div className="flex items-center gap-2">
        <Dot kind={item.bucket} />
        <button
          type="button"
          onClick={open}
          title="Open this chat in Irgatos"
          className="min-w-0 truncate text-left text-[12.5px] font-medium text-content hover:underline"
        >
          {item.title}
        </button>
        <span className="min-w-0 shrink truncate text-[11px] text-content/45">
          {item.project}
        </span>
        <span className="ml-auto shrink-0 text-[11px] tabular-nums text-content/40">
          {islandAge(item.at, now)}
        </span>
      </div>
      {item.bucket === "working" && item.activity ? (
        <p className="ml-5 mt-0.5 truncate text-[11px] text-content/50">
          {item.activity}
        </p>
      ) : null}
      {request?.kind === "approval" ? (
        <div className="ml-5 mt-1">
          <p className="text-[11.5px] leading-4 text-content/70">{request.label}</p>
          {request.detail ? (
            <p className="mt-1 truncate rounded bg-content/[0.05] px-2 py-1 font-mono text-[11px] text-content/75">
              {request.detail}
            </p>
          ) : null}
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            <Pill
              primary
              disabled={sent}
              onClick={() =>
                act({
                  kind: "approval",
                  sessionId,
                  requestId: request.requestId,
                  decision: "allow",
                })
              }
            >
              Allow once
            </Pill>
            <Pill
              disabled={sent}
              onClick={() =>
                act({
                  kind: "approval",
                  sessionId,
                  requestId: request.requestId,
                  decision: "deny",
                })
              }
            >
              Deny
            </Pill>
            <Pill onClick={open}>Open</Pill>
          </div>
        </div>
      ) : null}
      {request?.kind === "question" ? (
        <div className="ml-5 mt-1">
          <p className="text-[11.5px] leading-4 text-content/70">{request.prompt}</p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {request.quick?.options.map((option) => (
              <Pill
                key={option.id}
                disabled={sent}
                onClick={() =>
                  act({
                    kind: "question",
                    sessionId,
                    requestId: request.requestId,
                    reply: {
                      kind: "answered",
                      answers: { [request.quick!.questionId]: [option.id] },
                    },
                  })
                }
              >
                {option.label}
              </Pill>
            ))}
            <Pill primary={!request.quick} onClick={open}>
              {request.quick ? "Open" : "Open to answer"}
            </Pill>
          </div>
        </div>
      ) : null}
      {item.moreRequests ? (
        <p className="ml-5 mt-1 text-[11px] text-content/45">
          {item.moreRequests} more waiting in this chat
        </p>
      ) : null}
      {item.bucket === "finished" ? (
        <div className="ml-5 mt-1">
          <Pill onClick={open}>Open</Pill>
        </div>
      ) : null}
    </li>
  );
}

/** The island's one page: a small bar of counts that opens into the list. */
export function Island({ onChanged }: { onChanged(): void }) {
  const [view, setView] = useState<IslandView>(EMPTY);
  const [large, setLarge] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [sent, setSent] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const card = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    const take = (next: IslandView) => {
      if (disposed) return;
      onChanged();
      setView(next);
      setSent(new Set());
      setNow(Date.now());
    };
    void getCurrentWebviewWindow()
      .listen<IslandView>(ISLAND_CHANGED, (event) => take(event.payload))
      .then((unlisten) => (disposed ? unlisten() : (stop = unlisten)));
    void invoke<IslandView>("island_state").then(take).catch(console.error);
    const clock = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      disposed = true;
      stop?.();
      window.clearInterval(clock);
    };
  }, [onChanged]);

  // The native window follows the card, so nothing around it blocks clicks
  // meant for the app underneath.
  useLayoutEffect(() => {
    const element = card.current;
    if (!element) return;
    const fit = () => {
      const rect = element.getBoundingClientRect();
      void invoke("island_fit", {
        width: Math.ceil(rect.width) + MARGIN * 2,
        height: Math.ceil(rect.height) + MARGIN * 2,
      }).catch(() => undefined);
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Dragging anywhere that is not a button's own click moves the island; the
  // place is kept. A double click on its bar sends it back to the top centre.
  const press = useRef<{ x: number; y: number } | null>(null);
  /** Only a move the user made is saved; a resize moves the window too. */
  const dragged = useRef(false);
  const drag = {
    onMouseDown: (event: React.MouseEvent) => {
      if (event.button === 0) press.current = { x: event.screenX, y: event.screenY };
    },
    onMouseMove: (event: React.MouseEvent) => {
      const from = press.current;
      if (!from || event.buttons !== 1) return;
      if (Math.hypot(event.screenX - from.x, event.screenY - from.y) < 4) return;
      press.current = null;
      dragged.current = true;
      void getCurrentWindow()
        .startDragging()
        .catch(() => undefined);
    },
    onMouseUp: () => {
      press.current = null;
    },
  };
  useEffect(() => {
    let timer: number | undefined;
    let stop: (() => void) | undefined;
    let disposed = false;
    void getCurrentWindow()
      .onMoved(() => {
        window.clearTimeout(timer);
        if (!dragged.current) return;
        timer = window.setTimeout(() => {
          dragged.current = false;
          void invoke("island_moved").catch(() => undefined);
        }, 400);
      })
      .then((unlisten) => (disposed ? unlisten() : (stop = unlisten)));
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      stop?.();
    };
  }, []);
  const home = () => void invoke("island_moved", { reset: true }).catch(() => undefined);

  const act = (action: IslandAction) => {
    setError(null);
    if (action.kind === "approval" || action.kind === "question")
      setSent((before) => new Set(before).add(action.sessionId));
    void invoke("island_action", { action }).catch((reason: unknown) => {
      setSent(new Set());
      setError(typeof reason === "string" ? reason : "That did not go through.");
    });
    if (action.kind === "open" || action.kind === "app") setLarge(false);
  };

  const counts = (
    <>
      <Count kind="needsYou" value={view.needsYou} label="need you" />
      <Count kind="working" value={view.working} label="working" />
      <Count kind="finished" value={view.finished} label="finished" />
    </>
  );
  const shell =
    "border border-stroke bg-background-base text-content shadow-[0_6px_24px_rgba(0,0,0,0.22)]";
  const needsYou = view.items.filter((item) => item.bucket === "needsYou");
  const finished = view.items.filter((item) => item.bucket === "finished");
  const working = view.items.filter((item) => item.bucket === "working");
  const hidden =
    view.needsYou + view.finished + view.working - view.items.length;

  return (
    <div
      className="flex w-max select-none justify-center"
      style={{ padding: MARGIN }}
    >
      {large ? (
        <div
          ref={card}
          {...drag}
          className={`w-[520px] overflow-hidden rounded-2xl ${shell}`}
        >
          <div
            onDoubleClick={home}
            title="Drag to move · double-click to put it back"
            className="flex cursor-grab items-center gap-4 border-b border-stroke px-3 py-2"
          >
            {counts}
            <span className="ml-auto flex items-center gap-0.5">
              <IconButton label="Open Irgatos" onClick={() => act({ kind: "app" })}>
                <AppWindow className="size-3.5" strokeWidth={1.75} />
              </IconButton>
              <IconButton label="Make the island small" onClick={() => setLarge(false)}>
                <ChevronUp className="size-3.5" strokeWidth={1.75} />
              </IconButton>
              <IconButton
                label="Turn the island off (Settings turns it back on)"
                onClick={() => {
                  saveIslandEnabled(false);
                  void invoke("island_set_enabled", { enabled: false });
                }}
              >
                <X className="size-3.5" strokeWidth={1.75} />
              </IconButton>
            </span>
          </div>
          {error ? (
            <p role="alert" className="px-3 pt-2 text-[11px] text-red-400">
              {error}
            </p>
          ) : null}
          {view.items.length === 0 ? (
            <p className="px-3 py-4 text-center text-[12px] text-content/50">
              Nothing is waiting, working or newly finished.
            </p>
          ) : (
            <ul className="max-h-[560px] divide-y divide-stroke/60 overflow-y-auto">
              {[...needsYou, ...finished, ...working].map((item) => (
                <Row
                  key={`${item.bucket}:${item.sessionId}`}
                  item={item}
                  now={now}
                  sent={sent.has(item.sessionId)}
                  act={act}
                />
              ))}
            </ul>
          )}
          {hidden > 0 ? (
            <button
              type="button"
              onClick={() => act({ kind: "app" })}
              className="w-full border-t border-stroke px-3 py-1.5 text-left text-[11px] text-content/50 hover:text-content/80"
            >
              {hidden} more in Irgatos
            </button>
          ) : null}
        </div>
      ) : (
        <div ref={card} {...drag} className={`rounded-full ${shell}`}>
          <button
            type="button"
            onClick={() => setLarge(true)}
            title="Click to show what needs you · drag to move"
            className="flex items-center gap-4 rounded-full px-4 py-2 hover:bg-content/[0.04]"
          >
            {counts}
            <ChevronDown
              aria-hidden
              className="size-3.5 text-content/45"
              strokeWidth={1.75}
            />
          </button>
        </div>
      )}
    </div>
  );
}

function IconButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick(): void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="flex size-6 items-center justify-center rounded text-content/55 hover:bg-content/10 hover:text-content"
    >
      {children}
    </button>
  );
}
