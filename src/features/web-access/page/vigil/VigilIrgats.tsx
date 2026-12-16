import { IRGAT_STATUS_LABEL } from "../../../irgats/model/irgat";
import type { WebIrgat, WebIrgats } from "../../model/protocol";
import { write } from "../client";
import { navigate, openSheet } from "../route";
import { Mascot } from "../ui/Irgats";
import { Spinner, useAction } from "../ui/parts";
import {
  Bot,
  ChevronRight,
  Pause,
  Plus,
  Settings,
  Sparkles,
} from "../../../../shared/ui/icons";
import { Card, Kpi, PageHeader, Pill, type Tone } from "./kit";

const STATUS_TONE: Record<WebIrgat["status"], Tone> = {
  working: "info",
  "needs-you": "warn",
  idle: "neutral",
};

/**
 * The Mac's Irgats as Vigil cards: who works, who waits on you, who is
 * paused; each opens its chat, its topic chats, a new chat or its settings.
 */
export function VigilIrgats({ irgats }: { irgats: WebIrgats | null }) {
  const { busy, run } = useAction();
  const list = irgats?.irgats ?? [];
  const count = (test: (irgat: WebIrgat) => boolean) => list.filter(test).length;
  const open = (irgat: WebIrgat, sessionId?: string) =>
    void run(`${irgat.id}:${sessionId ?? ""}`, async () => {
      const opened = await write<{ sessionId: string }>("irgatOpen", {
        irgatId: irgat.id,
        ...(sessionId ? { sessionId } : {}),
      });
      navigate({ name: "chat", id: opened.sessionId });
    });
  const newChat = (irgat: WebIrgat) =>
    void run(`${irgat.id}:new`, async () => {
      const created = await write<{ sessionId: string }>("irgatNewChat", {
        irgatId: irgat.id,
      });
      navigate({ name: "chat", id: created.sessionId });
    });
  const create = () =>
    void run("create", async () => {
      const created = await write<{ irgatId: string }>("irgatCreate", {});
      openSheet({ name: "irgat", id: created.irgatId });
    });

  return (
    <div className="vg-page">
      <div className="vg-stack">
        <PageHeader
          title="Irgats"
          sub={
            !irgats
              ? "Loading…"
              : irgats.enabled
                ? "Agents that keep working on their own projects"
                : "Turned off in Irgatos settings on your Mac"
          }
          actions={
            irgats?.enabled ? (
              <button
                className="ig-primary web-press"
                disabled={busy !== null}
                onClick={create}
              >
                {busy === "create" ? <Spinner className="size-4" /> : <Plus className="size-4" />}
                New Irgat
              </button>
            ) : null
          }
        />
        {list.length ? (
          <div className="ig-kpis">
            <Kpi
              icon={<Sparkles className="size-4" />}
              label="Working"
              value={count((irgat) => irgat.status === "working")}
              tone="info"
            />
            <Kpi
              icon={<Bot className="size-4" />}
              label="Need you"
              value={count((irgat) => irgat.status === "needs-you")}
              tone="warn"
            />
            <Kpi
              icon={<Pause className="size-4" />}
              label="Paused"
              value={count((irgat) => !!irgat.paused)}
            />
            <Kpi icon={<Bot className="size-4" />} label="All" value={list.length} />
          </div>
        ) : null}
        {!irgats ? (
          <div className="flex justify-center py-16 text-(--ig-faint)">
            <Spinner className="size-5" />
          </div>
        ) : !list.length ? (
          <Card>
            <div className="ig-empty">
              {irgats.enabled
                ? "No Irgats yet. Add one, then tell it what to look after."
                : "Turn Irgats on in Irgatos settings on your Mac."}
            </div>
          </Card>
        ) : (
          <div className="ig-irgat-grid">
            {list.map((irgat) => (
              <IrgatCard
                key={irgat.id}
                irgat={irgat}
                busy={busy}
                onOpen={(sessionId) => open(irgat, sessionId)}
                onNewChat={() => newChat(irgat)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function IrgatCard({
  irgat,
  busy,
  onOpen,
  onNewChat,
}: {
  irgat: WebIrgat;
  busy: string | null;
  onOpen: (sessionId?: string) => void;
  onNewChat: () => void;
}) {
  const opening = (sessionId = "") => busy === `${irgat.id}:${sessionId}`;
  const line =
    irgat.activity ??
    (irgat.projects.length ? irgat.projects.join(", ") : "No projects yet");
  return (
    <section className="ig-card ig-irgat" data-status={irgat.status}>
      <button
        className="flex w-full items-center gap-3 text-left web-press"
        disabled={busy !== null}
        onClick={() => onOpen()}
      >
        <span className="ig-mascot">
          <Mascot mascot={irgat.mascot} status={irgat.status} className="size-8" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="ig-strong truncate text-[16px]">{irgat.name}</span>
            {irgat.paused ? (
              <Pill>Paused</Pill>
            ) : (
              <Pill tone={STATUS_TONE[irgat.status]}>
                {IRGAT_STATUS_LABEL[irgat.status]}
              </Pill>
            )}
          </span>
          <span
            className={`ig-meta mt-1 block truncate ${irgat.status === "working" ? "web-shimmer" : ""}`}
          >
            {line}
          </span>
        </span>
        {opening() ? (
          <Spinner className="size-4 text-(--ig-faint)" />
        ) : (
          <ChevronRight className="size-4 shrink-0 text-(--ig-faint)" />
        )}
      </button>
      {irgat.chats.length ? (
        <div className="mt-3">
          {irgat.chats.map((chat) => (
            <button
              key={chat.sessionId}
              className="ig-list-row web-press"
              disabled={busy !== null}
              onClick={() => onOpen(chat.sessionId)}
            >
              <span
                className="ig-dot"
                data-tone={STATUS_TONE[chat.status]}
                aria-hidden
              />
              <span className="ig-strong min-w-0 flex-1 truncate text-[14px] font-normal">
                {chat.title}
              </span>
              {opening(chat.sessionId) ? (
                <Spinner className="size-4 text-(--ig-faint)" />
              ) : (
                <ChevronRight className="size-4 shrink-0 text-(--ig-faint)" />
              )}
            </button>
          ))}
        </div>
      ) : null}
      <div className="mt-3 flex gap-2">
        <button
          className="ig-btn web-press flex-1"
          disabled={busy !== null}
          onClick={onNewChat}
        >
          {busy === `${irgat.id}:new` ? <Spinner className="size-4" /> : <Plus className="size-4" />}
          New chat
        </button>
        <button
          className="ig-btn web-press flex-1"
          onClick={() => openSheet({ name: "irgat", id: irgat.id })}
        >
          <Settings className="size-4" />
          Manage
        </button>
      </div>
    </section>
  );
}
