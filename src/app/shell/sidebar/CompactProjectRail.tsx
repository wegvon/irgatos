import {
  Artifacts,
  Chatting,
  FileScript,
  GitBranch,
  Inbox,
  Mail,
  Idea,
  Feed,
  Kanban,
  MessageSquare,
  PanelLeft,
  Radar,
  Search,
  Settings,
  StickyNote,
  Zap,
} from "../../../shared/ui/icons";
import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import { type SidebarTabId } from "../../../features/settings/model/appearance";
import { IS_MAC, MOD } from "../../../platform/tauri/platform";
import { collectRailProjects, type RecentProject } from "../../../features/projects/model/recents";
import { CompactRailAction } from "../CompactRailAction";
import { InboxNotificationMenu } from "../../../features/inbox/ui/InboxNotificationMenu";
import { ArtifactCount, ChatCount, chatLabel, type ChatIndicator } from "../RailAction";
import { irgatLook, irgatsView, subscribeIrgats } from "../../../features/irgats/model/irgat";
import { useRailIrgatsPinned } from "../../../features/settings/model/displayPrefs";
import type { PickerIrgats } from "../../../features/projects/ui/SearchableProjectPicker";
import { IrgatContextMenu, type IrgatRailProps } from "../IrgatRailSection";
import { RemindersRailAction } from "../../../features/reminders/ui/RemindersRailAction";
import { useFeedUnread } from "../../../features/feed/hooks/useFeedUnread";
import {
  CompactRailIrgat,
  fleetLabel,
  railAlertTotal,
  SearchableProjectPickerWithMenu,
} from "./SidebarProjectPicker";

export type SidebarTab = SidebarTabId;

export const TAB_LABELS: Record<SidebarTab, string> = {
  sessions: "Sessions",
  inbox: "Inbox",
  files: "Explorer",
  changes: "Changes",
  artifacts: "Artifacts",
};

const COMPACT_TAB_ICONS: Record<SidebarTab, typeof PanelLeft> = {
  sessions: Chatting,
  inbox: Inbox,
  files: FileScript,
  changes: GitBranch,
  artifacts: Artifacts,
};

export function CompactProjectRail({
  cwd,
  recents,
  busy,
  busyPaths,
  tabs,
  activeTab,
  tabShown,
  changesLabel,
  hasChanges,
  artifactsLabel,
  artifactCount,
  artifactsActive,
  onOpenArtifacts,
  inboxUnseen,
  onSelectProject,
  onOpenProject,
  onRemoveProject,
  onTabChange,
  onSearch,
  searchActive,
  onOpenInbox,
  inboxActive,
  onOpenChat,
  chatActive = false,
  chatIndicator,
  onOpenNotificationSettings,
  onOpenNotes,
  notesActive,
  onOpenAutomations,
  automationsActive,
  onOpenKanban,
  onOpenFleet,
  onOpenMail,
  onOpenIdeas,
  onOpenFeed,
  kanbanActive = false,
  fleetActive = false,
  mailActive = false,
  mailUnreadCount = 0,
  ideasActive = false,
  feedActive = false,
  fleetNeedsYou = 0,
  onOpenSettings,
  onTogglePanel,
  onLeaveActive,
  titleBarAbove,
  irgats,
  irgatViewActive = false,
}: {
  cwd: string;
  recents: RecentProject[];
  busy: boolean;
  /** Projects with an agent at work, marked in the picker. */
  busyPaths?: Iterable<string>;
  tabs: SidebarTab[];
  activeTab: SidebarTab;
  tabShown: boolean;
  changesLabel: string;
  hasChanges: boolean;
  artifactsLabel: string;
  artifactCount: number;
  artifactsActive: boolean;
  onOpenArtifacts?: () => void;
  inboxUnseen: boolean;
  onSelectProject?: (path: string) => void;
  onOpenProject?: () => void;
  onRemoveProject?: (path: string, options: { purgeData: boolean }) => void;
  onTabChange: (tab: SidebarTab) => void;
  onSearch?: () => void;
  searchActive: boolean;
  onOpenInbox?: () => void;
  inboxActive: boolean;
  onOpenChat?: () => void;
  chatActive?: boolean;
  chatIndicator?: ChatIndicator;
  onOpenNotificationSettings?: (projectPath?: string) => void;
  onOpenNotes?: () => void;
  notesActive: boolean;
  onOpenAutomations?: () => void;
  automationsActive: boolean;
  onOpenKanban?: () => void;
  onOpenFleet?: () => void;
  onOpenMail?: () => void;
  onOpenIdeas?: () => void;
  onOpenFeed?: () => void;
  kanbanActive?: boolean;
  fleetActive?: boolean;
  mailActive?: boolean;
  /** Unread mail, marked on the Mail button. */
  mailUnreadCount?: number;
  ideasActive?: boolean;
  feedActive?: boolean;
  /** Sessions waiting on the user, shown as the Fleet badge. */
  fleetNeedsYou?: number;
  onOpenSettings?: () => void;
  onTogglePanel?: () => void;
  onLeaveActive?: () => void;
  titleBarAbove: boolean;
  /** Irgats have no row here, so the project button lists them too. */
  irgats?: IrgatRailProps;
  /** A Irgat fills the main area: no workspace tab is the current one. */
  irgatViewActive?: boolean;
}) {
  const feedUnread = useFeedUnread();
  const roster = useSyncExternalStore(subscribeIrgats, irgatsView);
  const [compactIrgatMenu, setCompactIrgatMenu] = useState<{
    id: string;
    anchor: { x: number; y: number };
  }>();
  const irgatsPinned = useRailIrgatsPinned();
  const irgatItems = useMemo(() => {
    if (!irgats) return [];
    return roster.map((irgat) => ({
      id: irgat.id,
      ...irgatLook(irgat),
      status: irgats.states.get(irgat.id)?.status ?? "idle",
      // Chats waiting on you or unread, never reply totals.
      unseen: railAlertTotal(irgats.alerts?.get(irgat.id)),
    }));
  }, [irgats, roster]);
  const pickerIrgats = useMemo((): PickerIrgats | undefined => {
    if (!irgats) return undefined;
    return {
      // Pinned Irgats have their own buttons; the picker keeps "New irgat".
      items: irgatsPinned ? [] : irgatItems,
      activeId: irgats.activeId,
      onOpen: irgats.onOpen,
      onCreate: irgats.onCreate,
    };
  }, [irgats, irgatItems, irgatsPinned]);
  const [inboxMenu, setInboxMenu] = useState<{ x: number; y: number } | null>(
    null,
  );
  const inboxTrigger = useRef<HTMLElement | null>(null);
  const action = (active: boolean, open?: () => void) =>
    active && onLeaveActive ? onLeaveActive : open;
  const workspaceActive =
    !searchActive &&
    !inboxActive &&
    !notesActive &&
    !automationsActive &&
    !kanbanActive &&
    !fleetActive &&
    !mailActive &&
    !ideasActive &&
    !feedActive &&
    !chatActive &&
    !irgatViewActive;
  const openWorkspaceTab = (nextTab: SidebarTab) => {
    if (!workspaceActive) onLeaveActive?.();
    onTabChange(nextTab);
  };

  return (
    <nav
      aria-label="Project shortcuts"
      data-compact-project-rail
      className="sidebar-glass relative flex h-full w-12 shrink-0 flex-col items-center"
    >
      {titleBarAbove ? null : (
        <div
          className="h-10 w-full shrink-0 border-b border-stroke"
          data-tauri-drag-region="deep"
        />
      )}
      <span
        aria-hidden
        data-compact-rail-divider
        className={`pointer-events-none absolute bottom-0 right-0 w-px bg-stroke ${
          titleBarAbove ? "top-0" : "top-10"
        }`}
      />
      <div
        data-compact-rail-actions
        className="flex w-full shrink-0 flex-col items-center gap-1.5 py-1.5"
      >
        <CompactRailAction
          label="Expand projects"
          icon={PanelLeft}
          onClick={onTogglePanel}
        />
        {irgats && irgatsPinned && irgatItems.length ? (
          <>
            <div
              role="group"
              aria-label="Irgats"
              data-compact-rail-irgats
              className="flex flex-col items-center gap-1.5"
            >
              {irgatItems.map((irgat) => (
                <CompactRailIrgat
                  key={irgat.id}
                  name={irgat.name}
                  mascot={irgat.mascot}
                  color={irgat.color}
                  status={irgat.status}
                  active={irgat.id === irgats.activeId}
                  alert={irgats.alerts?.get(irgat.id)}
                  onClick={() => irgats.onOpen(irgat.id)}
                  onContextMenu={(anchor) =>
                    setCompactIrgatMenu({ id: irgat.id, anchor })
                  }
                />
              ))}
              {compactIrgatMenu ? (
                <IrgatContextMenu
                  key={compactIrgatMenu.id}
                  irgatId={compactIrgatMenu.id}
                  anchor={compactIrgatMenu.anchor}
                  onDelete={irgats.onDelete}
                  onClose={() => setCompactIrgatMenu(undefined)}
                />
              ) : null}
            </div>
            <span
              aria-hidden
              data-compact-rail-irgats-divider
              className="h-px w-6 shrink-0 bg-stroke"
            />
          </>
        ) : null}
        {onSelectProject ? (
          <SearchableProjectPickerWithMenu
            cwd={cwd}
            recents={recents}
            busy={busy}
            busyPaths={busyPaths}
            compact
            className="w-full justify-center"
            onSelectProject={onSelectProject}
            onOpenProject={onOpenProject}
            onRemoveProject={onRemoveProject}
            onOpenNotificationSettings={onOpenNotificationSettings}
            irgats={pickerIrgats}
          />
        ) : null}
        <div
          role="tablist"
          aria-label="Workspace"
          aria-orientation="vertical"
          className="flex flex-col items-center gap-1.5"
        >
          {tabs.map((itemId) => (
            <CompactRailAction
              key={itemId}
              tab
              label={itemId === "changes" ? changesLabel : TAB_LABELS[itemId]}
              icon={COMPACT_TAB_ICONS[itemId]}
              active={workspaceActive && tabShown && activeTab === itemId}
              dot={itemId === "changes" && hasChanges}
              onClick={() => openWorkspaceTab(itemId)}
            />
          ))}
        </div>
        <CompactRailAction
          label={`Search (${MOD}K)`}
          dockKind="search"
          icon={Search}
          active={searchActive}
          onClick={action(searchActive, onSearch)}
        />
        {onOpenInbox ? (
          <CompactRailAction
            label={inboxUnseen ? "Inbox, new items" : "Inbox"}
            dockKind="inbox"
            icon={Inbox}
            active={inboxActive}
            dot={inboxUnseen}
            onClick={action(inboxActive, onOpenInbox)}
            onOpenContextMenu={(x, y) => {
              inboxTrigger.current =
                document.activeElement instanceof HTMLElement
                  ? document.activeElement
                  : null;
              setInboxMenu({ x, y });
            }}
          />
        ) : null}
        {onOpenMail ? (
          <CompactRailAction
            label={mailUnreadCount > 0 ? `Mail (${mailUnreadCount} unread)` : "Mail"}
            dockKind="mail"
            icon={Mail}
            active={mailActive}
            dot={mailUnreadCount > 0}
            onClick={action(mailActive, onOpenMail)}
          />
        ) : null}
        {onOpenIdeas ? (
          <CompactRailAction
            label="Ideas"
            dockKind="ideas"
            icon={Idea}
            active={ideasActive}
            onClick={action(ideasActive, onOpenIdeas)}
          />
        ) : null}
        {IS_MAC ? <RemindersRailAction /> : null}
        {onOpenFeed ? (
          <CompactRailAction
            label={feedUnread > 0 ? `Feed (${feedUnread} unread)` : "Feed"}
            dockKind="feed"
            icon={Feed}
            active={feedActive}
            dot={feedUnread > 0}
            onClick={action(feedActive, onOpenFeed)}
          />
        ) : null}
        {onOpenChat ? (
          <CompactRailAction
            label={chatLabel(chatIndicator)}
            dockKind="chat"
            icon={MessageSquare}
            active={chatActive}
            onClick={action(chatActive, onOpenChat)}
            badge={
              <ChatCount
                indicator={chatIndicator}
                className="absolute -right-0.5 -top-0.5 h-3.5 min-w-3.5 px-0.5 text-[9px]"
              />
            }
          />
        ) : null}
        {onOpenNotes ? (
          <CompactRailAction
            label="Notes"
            dockKind="notes"
            icon={StickyNote}
            active={notesActive}
            onClick={action(notesActive, onOpenNotes)}
          />
        ) : null}
        <CompactRailAction
          label="Automations"
          dockKind="automations"
          icon={Zap}
          active={automationsActive}
          onClick={action(automationsActive, onOpenAutomations)}
        />
        {onOpenKanban ? (
          <CompactRailAction
            label="Board"
            dockKind="kanban"
            icon={Kanban}
            active={kanbanActive}
            onClick={action(kanbanActive, onOpenKanban)}
          />
        ) : null}
        {onOpenFleet ? (
          <CompactRailAction
            label={fleetLabel(fleetNeedsYou)}
            dockKind="fleet"
            icon={Radar}
            active={fleetActive}
            count={fleetNeedsYou}
            onClick={action(fleetActive, onOpenFleet)}
          />
        ) : null}
        <CompactRailAction
          label={artifactsLabel}
          icon={Artifacts}
          active={artifactsActive}
          onClick={onOpenArtifacts}
          badge={
            <ArtifactCount
              count={artifactCount}
              className="absolute -right-0.5 -top-0.5 h-3.5 min-w-3.5 px-0.5 text-[9px]"
            />
          }
        />
      </div>
      <div className="min-h-2 flex-1" />
      <div className="flex w-full flex-col items-center gap-1 py-1.5">
        <CompactRailAction
          label={`Settings (${MOD},)`}
          icon={Settings}
          onClick={onOpenSettings}
        />
      </div>
      {inboxMenu ? (
        <InboxNotificationMenu
          {...inboxMenu}
          projectPaths={[...collectRailProjects(recents, cwd).keys()]}
          onOpenSettings={onOpenNotificationSettings}
          onClose={() => {
            setInboxMenu(null);
            inboxTrigger.current?.focus();
          }}
        />
      ) : null}
    </nav>
  );
}
