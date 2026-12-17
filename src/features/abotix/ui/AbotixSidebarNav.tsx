import type { ComponentType } from "react";
import {
  Artifacts,
  Bell,
  DashboardSquare,
  Feed,
  File,
  Idea,
  Inbox,
  Kanban,
  Mail,
  Zap,
} from "../../../shared/ui/icons";
import { useFeedUnread } from "../../feed/hooks/useFeedUnread";
import { useDeveloperMode } from "../../settings/model/displayPrefs";
import { isDocked, openInDock, undockSurfaceNow, useDockLayout } from "../../workspace/model/surfaceDock";
import { requestOpenSurface, showFleetHome } from "../model/navigation";
import { NavBadge } from "./AbotixSidebarParts";

export type AbotixNavProps = {
  onOpenFleet?: () => void;
  fleetActive?: boolean;
  fleetNeedsYou?: number;
  onOpenInbox?: () => void;
  inboxActive?: boolean;
  inboxUnseen?: boolean;
  onOpenMail?: () => void;
  mailActive?: boolean;
  mailUnreadCount?: number;
  onOpenNotes?: () => void;
  notesActive?: boolean;
  notesEnabled?: boolean;
  onOpenKanban?: () => void;
  kanbanActive?: boolean;
  onOpenIdeas?: () => void;
  ideasActive?: boolean;
  onOpenFeed?: () => void;
  feedActive?: boolean;
  onOpenAutomations?: () => void;
  automationsActive?: boolean;
  onOpenArtifacts?: (reveal: boolean) => void;
  artifactCount?: number;
};

type Item = {
  id: string;
  label: string;
  hint?: string;
  icon: ComponentType<{ className?: string }>;
  active?: boolean;
  badge?: number;
  tone?: "blue" | "red";
  dot?: boolean;
  onClick?: () => void;
};

/** The Workspace menu: every page of the app, one click each, live badges. */
export function AbotixSidebarNav(props: AbotixNavProps) {
  const developerMode = useDeveloperMode();
  const feedUnread = useFeedUnread();
  const remindersOpen = isDocked(useDockLayout(), "reminders");
  const items: Item[] = [
    {
      id: "fleet",
      label: "Home / Fleet",
      icon: DashboardSquare,
      active: props.fleetActive,
      badge: props.fleetNeedsYou,
      tone: "red",
      // Always lands on Fleet's Home tab, whatever tab it was left on.
      onClick: () => {
        showFleetHome();
        if (props.onOpenFleet) props.onOpenFleet();
        else requestOpenSurface("fleet-home");
      },
    },
    {
      id: "inbox",
      label: "Inbox",
      icon: Inbox,
      active: props.inboxActive,
      dot: props.inboxUnseen,
      // The Inbox is a developer page; the other rails hide it the same way.
      onClick: developerMode ? props.onOpenInbox : undefined,
    },
    { id: "mail", label: "Mail", icon: Mail, active: props.mailActive, badge: props.mailUnreadCount, tone: "blue", onClick: props.onOpenMail },
    { id: "notes", label: "Notes", icon: File, active: props.notesActive, onClick: props.notesEnabled === false ? undefined : props.onOpenNotes },
    { id: "board", label: "Board", icon: Kanban, active: props.kanbanActive, onClick: props.onOpenKanban },
    { id: "ideas", label: "Ideas", icon: Idea, active: props.ideasActive, onClick: props.onOpenIdeas },
    { id: "feed", label: "Feed", icon: Feed, active: props.feedActive, badge: feedUnread, tone: "blue", onClick: props.onOpenFeed },
    { id: "automations", label: "Automations", icon: Zap, active: props.automationsActive, onClick: props.onOpenAutomations },
    {
      id: "reminders",
      label: "Reminders",
      icon: Bell,
      active: remindersOpen,
      onClick: () => (remindersOpen ? undockSurfaceNow("reminders") : openInDock("reminders")),
    },
    {
      id: "artifacts",
      label: "Artifacts",
      icon: Artifacts,
      badge: props.artifactCount,
      onClick: props.onOpenArtifacts ? () => props.onOpenArtifacts?.(true) : undefined,
    },
  ];
  return (
    <nav className="abx-sb-nav" aria-label="Workspace" data-abx-sb-nav>
      <div className="abx-sb-lbl">Workspace</div>
      {items.map(({ id, label, icon: Icon, active, badge, tone, dot, onClick }) =>
        onClick ? (
          <button
            key={id}
            type="button"
            className="abx-sb-nav-item"
            data-abx-nav={id}
            aria-current={active ? "page" : undefined}
            onClick={onClick}
          >
            <Icon className="size-4" />
            <span className="abx-sb-ell">{label}</span>
            {dot ? <span className="abx-sb-dot" aria-label="New" /> : null}
            <NavBadge count={badge ?? 0} tone={tone} />
          </button>
        ) : null,
      )}
    </nav>
  );
}
