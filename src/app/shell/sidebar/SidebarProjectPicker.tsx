import { hasRailAlert, railAlertLabel, type RailAlertCounts } from "../RailAlert";
import {
  Artifacts,
  Inbox,
  Mail,
  Idea,
  Feed,
  Kanban,
  MessageSquare,
  Plus,
  Radar,
  Search,
  StickyNote,
  Zap,
} from "../../../shared/ui/icons";
import { useRef, useState, type ComponentProps } from "react";
import { MOD } from "../../../platform/tauri/platform";
import { collectRailProjects, type RecentProject } from "../../../features/projects/model/recents";
import { InboxNotificationMenu } from "../../../features/inbox/ui/InboxNotificationMenu";
import {
  ArtifactCount,
  artifactsLabel as artifactsMenuLabel,
  ChatCount,
  chatLabel,
  FleetNeedsYouCount,
  type ChatIndicator,
} from "../RailAction";
import { IconButton } from "../TitleBar";
import { SearchableProjectPicker } from "../../../features/projects/ui/SearchableProjectPicker";
import { useProjectMenu } from "../useProjectMenu";
import { IRGAT_STATUS_LABEL, type IrgatStatus } from "../../../features/irgats/model/irgat";
import { IrgatRailMascot } from "../../../features/irgats/ui/IrgatRailMascot";
import { useFeedUnread } from "../../../features/feed/hooks/useFeedUnread";

/** Project picker whose rows open the shared project context menu. */
export function SearchableProjectPickerWithMenu({
  onRemoveProject,
  onOpenNotificationSettings,
  ...pickerProps
}: Omit<
  ComponentProps<typeof SearchableProjectPicker>,
  "onProjectContextMenu" | "projectMenuActive"
> & {
  onRemoveProject?: (path: string, options: { purgeData: boolean }) => void;
  onOpenNotificationSettings?: (projectPath?: string) => void;
}) {
  const projectMenu = useProjectMenu({
    onRemoveProject,
    onOpenNotificationSettings,
  });
  return (
    <>
      <SearchableProjectPicker
        {...pickerProps}
        onProjectContextMenu={projectMenu.open}
        projectMenuActive={projectMenu.isActive}
      />
      {projectMenu.element}
    </>
  );
}

export function SidebarProjectPicker({
  cwd,
  recents,
  busy,
  busyPaths,
  onSelectProject,
  onOpenProject,
  onRemoveProject,
  onNew,
  onSearch,
  onOpenInbox,
  onOpenChat,
  chatActive = false,
  chatIndicator,
  chatShortcut,
  onOpenNotificationSettings,
  onOpenNotes,
  onOpenAutomations,
  onOpenKanban,
  onOpenFleet,
  onOpenMail,
  onOpenIdeas,
  onOpenFeed,
  searchActive = false,
  inboxActive = false,
  notesActive = false,
  automationsActive = false,
  kanbanActive = false,
  fleetActive = false,
  mailActive = false,
  ideasActive = false,
  feedActive = false,
  fleetNeedsYou = 0,
  onOpenArtifacts,
  artifactsActive = false,
  artifactCount = 0,
  inboxUnseen = false,
  mailUnreadCount = 0,
}: {
  cwd: string;
  recents: RecentProject[];
  busy: boolean;
  /** Projects with an agent at work, marked in the picker. */
  busyPaths?: Iterable<string>;
  onSelectProject: (path: string) => void;
  onOpenProject?: () => void;
  onRemoveProject?: (path: string, options: { purgeData: boolean }) => void;
  onNew?: () => string | void;
  onOpenArtifacts?: () => void;
  artifactsActive?: boolean;
  artifactCount?: number;
  onSearch?: () => void;
  onOpenInbox?: () => void;
  onOpenChat?: () => void;
  chatActive?: boolean;
  chatIndicator?: ChatIndicator;
  chatShortcut?: string;
  onOpenNotificationSettings?: (projectPath?: string) => void;
  onOpenNotes?: () => void;
  onOpenAutomations?: () => void;
  onOpenKanban?: () => void;
  onOpenFleet?: () => void;
  onOpenMail?: () => void;
  onOpenIdeas?: () => void;
  onOpenFeed?: () => void;
  searchActive?: boolean;
  inboxActive?: boolean;
  notesActive?: boolean;
  automationsActive?: boolean;
  kanbanActive?: boolean;
  fleetActive?: boolean;
  mailActive?: boolean;
  ideasActive?: boolean;
  feedActive?: boolean;
  /** Sessions waiting on the user, shown as the Fleet badge. */
  fleetNeedsYou?: number;
  inboxUnseen?: boolean;
  /** Unread mail, marked beside the Mail button. */
  mailUnreadCount?: number;
}) {
  const feedUnread = useFeedUnread();
  const [inboxMenu, setInboxMenu] = useState<{ x: number; y: number } | null>(
    null,
  );
  const inboxTrigger = useRef<HTMLElement | null>(null);
  return (
    <div
      className="flex h-9 items-center gap-0.5 border-b border-stroke px-2"
      data-tauri-drag-region="deep"
    >
      <SearchableProjectPickerWithMenu
        cwd={cwd}
        recents={recents}
        busy={busy}
        busyPaths={busyPaths}
        className="flex-1"
        onSelectProject={onSelectProject}
        onOpenProject={onOpenProject}
        onRemoveProject={onRemoveProject}
        onOpenNotificationSettings={onOpenNotificationSettings}
      />
      <div className="ml-auto flex items-center">
        {onNew ? (
          <IconButton label={`New tab (${MOD}T)`} onClick={onNew}>
            <Plus className="size-3.5" strokeWidth={1.75} />
          </IconButton>
        ) : null}
        {onSearch ? (
          <IconButton
            label={`Search (${MOD}K)`}
            dockKind="search"
            active={searchActive}
            onClick={onSearch}
          >
            <Search className="size-3.5" strokeWidth={1.75} />
          </IconButton>
        ) : null}
        {onOpenInbox ? (
          <IconButton
            label={inboxUnseen ? "Inbox, new items" : "Inbox"}
            dockKind="inbox"
            active={inboxActive}
            onClick={onOpenInbox}
            onOpenContextMenu={(x, y) => {
              inboxTrigger.current =
                document.activeElement instanceof HTMLElement
                  ? document.activeElement
                  : null;
              setInboxMenu({ x, y });
            }}
          >
            <span className="relative">
              <Inbox className="size-3.5" strokeWidth={1.75} />
              {inboxUnseen ? (
                <span
                  aria-hidden
                  className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-accent"
                />
              ) : null}
            </span>
          </IconButton>
        ) : null}
        {onOpenMail ? (
          <IconButton
            dockKind="mail"
            label={mailUnreadCount > 0 ? `Mail (${mailUnreadCount} unread)` : "Mail"}
            active={mailActive}
            onClick={onOpenMail}
          >
            <span className="relative">
              <Mail className="size-3.5" strokeWidth={1.75} />
              {mailUnreadCount > 0 ? (
                <span
                  aria-hidden
                  className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-accent"
                />
              ) : null}
            </span>
          </IconButton>
        ) : null}
        {onOpenIdeas ? (
          <IconButton dockKind="ideas" label="Ideas" active={ideasActive} onClick={onOpenIdeas}>
            <Idea className="size-3.5" strokeWidth={1.75} />
          </IconButton>
        ) : null}
        {onOpenFeed ? (
          <IconButton
            dockKind="feed"
            label={feedUnread > 0 ? `Feed (${feedUnread} unread)` : "Feed"}
            active={feedActive}
            onClick={onOpenFeed}
          >
            <span className="relative">
              <Feed className="size-3.5" strokeWidth={1.75} />
              {feedUnread > 0 ? (
                <span
                  aria-hidden
                  className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-accent"
                />
              ) : null}
            </span>
          </IconButton>
        ) : null}
        {onOpenChat ? (
          <IconButton
            label={
              chatShortcut
                ? `${chatLabel(chatIndicator)} (${chatShortcut})`
                : chatLabel(chatIndicator)
            }
            dockKind="chat"
            active={chatActive}
            onClick={onOpenChat}
          >
            <span className="relative">
              <MessageSquare className="size-3.5" strokeWidth={1.75} />
              <ChatCount
                indicator={chatIndicator}
                className="absolute -right-2 -top-1.5 h-3.5 min-w-3.5 px-0.5 text-[9px]"
              />
            </span>
          </IconButton>
        ) : null}
        {onOpenNotes ? (
          <IconButton dockKind="notes" label="Notes" active={notesActive} onClick={onOpenNotes}>
            <StickyNote className="size-3.5" strokeWidth={1.75} />
          </IconButton>
        ) : null}
        {onOpenAutomations ? (
          <IconButton
            label="Automations"
            dockKind="automations"
            active={automationsActive}
            onClick={onOpenAutomations}
          >
            <Zap className="size-3.5" strokeWidth={1.75} />
          </IconButton>
        ) : null}
        {onOpenKanban ? (
          <IconButton dockKind="kanban" label="Board" active={kanbanActive} onClick={onOpenKanban}>
            <Kanban className="size-3.5" strokeWidth={1.75} />
          </IconButton>
        ) : null}
        {onOpenFleet ? (
          <IconButton
            label={fleetLabel(fleetNeedsYou)}
            dockKind="fleet"
            active={fleetActive}
            onClick={onOpenFleet}
          >
            <span className="relative">
              <Radar className="size-3.5" strokeWidth={1.75} />
              <FleetNeedsYouCount
                count={fleetNeedsYou}
                className="absolute -right-2 -top-1.5 h-3.5 min-w-3.5 px-0.5 text-[9px]"
              />
            </span>
          </IconButton>
        ) : null}
        {onOpenArtifacts ? (
          <IconButton
            label={artifactsMenuLabel(artifactCount)}
            active={artifactsActive}
            onClick={onOpenArtifacts}
          >
            <span className="relative">
              <Artifacts className="size-3.5" strokeWidth={1.75} />
              <ArtifactCount
                count={artifactCount}
                className="absolute -right-2 -top-1.5 h-3.5 min-w-3.5 px-0.5 text-[9px]"
              />
            </span>
          </IconButton>
        ) : null}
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
    </div>
  );
}

export function fleetLabel(needsYou: number): string {
  if (!needsYou) return "Fleet";
  return `Fleet, ${needsYou} ${needsYou === 1 ? "session needs" : "sessions need"} you`;
}

export function railAlertTotal(alert: RailAlertCounts | undefined): number {
  return alert ? alert.needsYou + alert.unread : 0;
}

export function CompactRailIrgat({
  name,
  mascot,
  color,
  status,
  active,
  alert,
  onClick,
  onContextMenu,
}: {
  name: string;
  mascot: string;
  color: string;
  status: IrgatStatus;
  active: boolean;
  /** Chats waiting on the user or holding an unread reply. */
  alert?: RailAlertCounts;
  onClick: () => void;
  /** Opens the Irgat's menu, as a right-click does on the full rail. */
  onContextMenu?: (anchor: { x: number; y: number }) => void;
}) {
  const label = `${name}, ${IRGAT_STATUS_LABEL[status]}`;
  const alertLabel = railAlertLabel(alert);
  const alerted = hasRailAlert(alert);
  // Waiting on you outranks unread; the label still names both.
  const badgeCount = alert
    ? alert.needsYou > 0
      ? alert.needsYou
      : alert.unread
    : 0;
  return (
    <button
      type="button"
      title={`${name}\n${IRGAT_STATUS_LABEL[status]}`}
      aria-label={alertLabel ? `${label}, ${alertLabel}` : label}
      aria-current={active ? "true" : undefined}
      data-compact-rail-irgat
      onClick={onClick}
      onContextMenu={
        onContextMenu
          ? (event) => {
              event.preventDefault();
              onContextMenu({ x: event.clientX, y: event.clientY });
            }
          : undefined
      }
      className={`relative grid size-8 shrink-0 place-items-center rounded-md active:scale-[0.97] ${
        active
          ? "bg-selection"
          : alerted
            ? "hover:bg-content/10"
            : "opacity-65 hover:bg-content/10 hover:opacity-100"
      }`}
    >
      <IrgatRailMascot name={mascot} color={color} status={status} />
      {alert && alerted ? (
        <span
          aria-hidden
          data-irgat-unread={railAlertTotal(alert)}
          className={`absolute -right-0.5 -top-0.5 grid h-3.5 min-w-3.5 place-items-center rounded-full px-0.5 text-[9px] font-semibold tabular-nums leading-none ${
            alert.needsYou > 0
              ? "bg-amber-500 text-black"
              : "bg-accent text-on-accent"
          }`}
        >
          {badgeCount > 99 ? "99+" : badgeCount}
        </span>
      ) : null}
    </button>
  );
}
