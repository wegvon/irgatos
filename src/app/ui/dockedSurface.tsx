import type { ComponentProps } from "react";
import { isFreeChatSession } from "../../features/freechat/model/freeChat";
import { findIrgat, isIrgatSession } from "../../features/irgats/model/irgat";
import { sameProjectPath } from "../../features/projects/model/recents";
import {
  sessionDisplayTitle,
  type Session,
} from "../../features/sessions/model/session";
import {
  SessionPane,
  type SessionPaneProps,
} from "../../features/sessions/ui/SessionPane";
import { leafIds, type LayoutNode } from "../../features/workspace/model/layout";
import {
  chatDockItem,
  dockedChatId,
  dockedIrgatId,
  dockedProjectPath,
  revealDockedSurface,
  setDockedProjectChat,
  type DockItem,
} from "../../features/workspace/model/surfaceDock";
import { FreeChatView } from "../lazySurfaces";
import { ChatInPanelNotice, DockedElsewhereNotice } from "./ChatPlacementNotices";
import {
  renderSurfaceView,
  type SurfaceViewDeps,
  type SurfaceViewKind,
} from "./surfaceViews";

/** The props every chat pane shares, whatever surface draws it. */
export type SharedSessionPaneProps = Omit<
  SessionPaneProps,
  "session" | "visible" | "focused" | "inSplit" | "composerFocused"
>;

/** The Chat page's list props, the same in the page and in a panel. */
export type FreeChatListProps = Pick<
  ComponentProps<typeof FreeChatView>,
  | "rows"
  | "loading"
  | "error"
  | "onRetry"
  | "boardIds"
  | "shortcut"
  | "onNewChat"
  | "onShowList"
  | "onRename"
  | "onPin"
  | "onDelete"
  | "onBoard"
  | "onOpenInPanel"
>;

/**
 * Whether a chat is already in front in the main area: the Irgat page's
 * chat, or a pane of the active tab while no workspace page covers it.
 */
export function isShownInMainArea(
  sessionId: string,
  view: {
    pageOpen: boolean;
    irgatViewId: string | null | undefined;
    activeLayout: LayoutNode | undefined;
  },
) {
  return (
    !view.pageOpen &&
    (view.irgatViewId
      ? view.irgatViewId === sessionId
      : !!view.activeLayout && leafIds(view.activeLayout).includes(sessionId))
  );
}

/** A project panel's chats, and the one it shows: the pick, a busy one, or the newest. */
export function pickDockedProjectChat(
  sessions: readonly Session[],
  project: string,
  pickedId: string | undefined,
) {
  const choices = sessions.filter(
    (session) =>
      sameProjectPath(session.cwd, project) &&
      !session.inboxAsk &&
      !session.ephemeral &&
      !isIrgatSession(session.id) &&
      !isFreeChatSession(session),
  );
  const chosen =
    choices.find((session) => session.id === pickedId) ??
    choices.find((session) => session.busy) ??
    choices[choices.length - 1];
  return { choices, chosen };
}

export type DockedSurfaceContext = {
  sessions: Session[];
  sessionPaneProps: SharedSessionPaneProps;
  composerFocusToken: number;
  /** Whether a workspace page covers the main area. */
  pageOpen: boolean;
  irgatViewId: string | null | undefined;
  activeLayout: LayoutNode | undefined;
  dockedProjectChats: Record<string, string>;
  notesEnabled: boolean;
  views: SurfaceViewDeps;
  freeChat: Session | undefined;
  freeChatId: string | undefined;
  freeChatInPanel: boolean;
  freeChatList: FreeChatListProps;
  setFreeChatId: (id: string | undefined) => void;
};

/** What a docked panel shows for its kind: a chat, a project's chats, or a page. */
export function renderDockedSurface(
  kind: DockItem,
  dockFocused: boolean,
  ctx: DockedSurfaceContext,
) {
  const { sessions, sessionPaneProps, composerFocusToken } = ctx;
  // A chat already in front in the main area is not drawn a second time in
  // a panel.
  const dockedPane = (session: Session) =>
    isShownInMainArea(session.id, ctx) ? (
      <DockedElsewhereNotice />
    ) : (
      <SessionPane
        {...sessionPaneProps}
        key={session.id}
        session={session}
        visible
        focused={dockFocused}
        inSplit={false}
        addToChatTarget={false}
        composerFocused={dockFocused}
        composerFocusToken={composerFocusToken}
        onSecondOpinion={undefined}
        onHandoff={undefined}
      />
    );
  const loading = (
    <div className="grid flex-1 place-items-center text-[12px] text-content/45">
      Loading chat…
    </div>
  );
  const panelIrgatId = dockedIrgatId(kind);
  if (panelIrgatId) {
    const sessionId = findIrgat(panelIrgatId)?.sessionId;
    const irgatSession = sessionId
      ? sessions.find((session) => session.id === sessionId)
      : undefined;
    return irgatSession ? dockedPane(irgatSession) : loading;
  }
  const panelProject = dockedProjectPath(kind);
  if (panelProject) {
    const { choices, chosen } = pickDockedProjectChat(
      sessions,
      panelProject,
      ctx.dockedProjectChats[panelProject],
    );
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {choices.length > 1 ? (
          <div className="flex h-8 shrink-0 items-center gap-2 border-b border-stroke px-2">
            <select
              aria-label="Chat shown in this panel"
              value={chosen?.id ?? ""}
              onChange={(event) =>
                setDockedProjectChat(panelProject, event.target.value)
              }
              className="min-w-0 flex-1 truncate rounded bg-transparent text-[12px] text-content/80 outline-none hover:bg-content/5"
            >
              {choices.map((session) => (
                <option key={session.id} value={session.id}>
                  {(session.busy ? "● " : "") +
                    sessionDisplayTitle(session.title, session.harness)}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        {chosen ? (
          dockedPane(chosen)
        ) : (
          <div className="grid flex-1 place-items-center p-6 text-center text-[12px] text-content/50">
            No open chats in this project yet. Open one from the sidebar and it
            shows here.
          </div>
        )}
      </div>
    );
  }
  const panelChatId = dockedChatId(kind);
  if (panelChatId) {
    const chat = sessions.find((session) => session.id === panelChatId);
    if (chat && !isFreeChatSession(chat)) return dockedPane(chat);
    return chat ? (
      <SessionPane
        {...sessionPaneProps}
        key={chat.id}
        session={chat}
        visible
        focused={dockFocused}
        inSplit={false}
        composerFocused={dockFocused}
        composerFocusToken={composerFocusToken}
        onSecondOpinion={undefined}
        onHandoff={undefined}
      />
    ) : (
      loading
    );
  }
  // A docked view closes from its own header; Escape or a view's back action
  // inside it should not drop it.
  const close = () => {};
  if (kind === "notes" && !ctx.notesEnabled) return null;
  if (kind === "chat") {
    const { freeChat } = ctx;
    return (
      <FreeChatView
        {...ctx.freeChatList}
        activeId={ctx.freeChatId}
        pane={
          freeChat && ctx.freeChatInPanel ? (
            <ChatInPanelNotice
              onShow={() => revealDockedSurface(chatDockItem(freeChat.id))}
            />
          ) : freeChat ? (
            <SessionPane
              {...sessionPaneProps}
              key={freeChat.id}
              session={freeChat}
              visible
              focused={dockFocused}
              inSplit={false}
              composerFocused={dockFocused}
              composerFocusToken={composerFocusToken}
              onSecondOpinion={undefined}
              onHandoff={undefined}
            />
          ) : undefined
        }
        besideRail
        onClose={close}
        onSelect={(id) => ctx.setFreeChatId(id)}
      />
    );
  }
  if (!SURFACE_VIEW_KINDS.has(kind)) return undefined;
  return renderSurfaceView(kind as SurfaceViewKind, ctx.views, {
    besideRail: true,
    docked: true,
    onClose: close,
  });
}

const SURFACE_VIEW_KINDS: ReadonlySet<string> = new Set<SurfaceViewKind>([
  "search",
  "inbox",
  "notes",
  "automations",
  "kanban",
  "fleet",
  "feed",
  "mail",
  "ideas",
  "reminders",
]);
