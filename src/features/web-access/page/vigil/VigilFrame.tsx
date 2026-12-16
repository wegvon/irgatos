import { useEffect, useState, type ComponentType, type ReactNode } from "react";
import type { Screen } from "../route";
import { navigate, openSheet } from "../route";
import { WORKSPACE_SCREENS } from "../ui/Workspace";
import { BrandMark } from "../ui/parts";
import {
  Bell,
  Bot,
  ChevronRight,
  CircleDot,
  DashboardSquare,
  Folder,
  FolderTree,
  Idea,
  Inbox,
  Mail,
  Menu,
  MessageSquare,
  Monitor,
  Plus,
  Radar,
  Search,
  Zap,
} from "../../../../shared/ui/icons";

type Icon = ComponentType<{ className?: string }>;

/** One entry of the navigation: a screen, or a sheet such as Projects. */
type Item = {
  id: string;
  label: string;
  Icon: Icon;
  go: () => void;
  on: (screen: Screen) => boolean;
  count?: "needsYou" | "inbox";
};

const screenItem = (
  name: Exclude<Screen["name"], "chat" | "mailThread" | "idea">,
  label: string,
  Icon: Icon,
  also: string[] = [],
): Item => ({
  id: name,
  label,
  Icon,
  go: () => navigate({ name } as Screen),
  on: (screen) => screen.name === name || also.includes(screen.name),
});

const OVERVIEW: Item = {
  ...screenItem("home", "Overview", Radar, ["today"]),
  count: "needsYou",
};
const CHATS = screenItem("chats", "Chats", MessageSquare);
const PROJECTS: Item = {
  id: "projects",
  label: "Projects",
  Icon: Folder,
  go: () => openSheet({ name: "projects" }),
  on: () => false,
};
const INBOX: Item = { ...screenItem("inbox", "Inbox", Inbox), count: "inbox" };
const IRGATS = screenItem("irgats", "Irgats", Bot);

const GROUPS: { label: string; items: Item[] }[] = [
  {
    label: "Workspace",
    items: [
      OVERVIEW,
      CHATS,
      PROJECTS,
      INBOX,
      screenItem("search", "Search", Search),
    ],
  },
  {
    label: "Agents",
    items: [
      IRGATS,
      screenItem("goals", "Goals", CircleDot),
      screenItem("agents", "Agent tree", FolderTree),
      screenItem("automations", "Automations", Zap),
    ],
  },
  {
    label: "Personal",
    items: [
      screenItem("ideas", "Ideas", Idea),
      screenItem("mail", "Mail", Mail, ["mailThread"]),
      ...WORKSPACE_SCREENS.map((entry) =>
        screenItem(entry.name, entry.label, entry.Icon),
      ),
    ],
  },
];

/** The page's name in the top bar. */
export function vigilTitle(screen: Screen): string {
  if (screen.name === "chat") return "Chat";
  for (const group of GROUPS)
    for (const item of group.items) if (item.on(screen)) return item.label;
  return "Overview";
}

type Counts = { needsYou: number; inbox: number };

/**
 * The Vigil shell: on the iPad a grouped sidebar beside a framed page with a
 * breadcrumb bar; on the phone a top bar and a five-tab bar, the rest of the
 * pages under More. `overlay` covers the frame on the phone (an open chat).
 */
export function VigilFrame({
  wide,
  screen,
  counts,
  macLabel,
  inert,
  onNeedsYou,
  onNewChat,
  overlay,
  children,
}: {
  wide: boolean;
  screen: Screen;
  counts: Counts;
  macLabel: string;
  /** A sheet or an overlay is open over the frame. */
  inert: boolean;
  onNeedsYou: () => void;
  onNewChat: () => void;
  overlay?: ReactNode;
  children: ReactNode;
}) {
  const [more, setMore] = useState(false);
  // Any move closes More.
  useEffect(() => setMore(false), [screen]);
  const title = vigilTitle(screen);

  const bell = (
    <button
      className="ig-icon-btn web-press"
      aria-label={
        counts.needsYou
          ? `${counts.needsYou} waiting on you`
          : "Nothing waits on you"
      }
      onClick={onNeedsYou}
    >
      <Bell className="size-[17px]" />
      {counts.needsYou ? (
        <span className="ig-count">{counts.needsYou}</span>
      ) : null}
    </button>
  );
  const newChat = (
    <button className="ig-primary web-press" onClick={onNewChat}>
      <Plus className="size-4" strokeWidth={2.2} />
      New chat
    </button>
  );

  if (wide)
    return (
      <div className="vg-app">
        <div className="contents" inert={inert}>
          <nav className="vg-sidebar" aria-label="Main">
            <div className="vg-brand">
              <BrandMark className="size-[26px] rounded-[8px]" />
              Irgatos
            </div>
            <NavGroups screen={screen} counts={counts} />
            <div className="vg-foot">
              <button
                className="vg-nav"
                onClick={() => openSheet({ name: "services" })}
              >
                <Monitor />
                Your Mac
                <span className="ml-auto truncate text-[12.5px] text-(--ig-faint)">
                  {macLabel}
                </span>
              </button>
            </div>
          </nav>
          <div className="vg-frame">
            <header className="vg-topbar">
              <div className="vg-crumbs">
                <DashboardSquare />
                <span>Irgatos</span>
                <ChevronRight />
                <span className="vg-crumb-now">{title}</span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  className="ig-search web-press w-[220px] min-[1100px]:w-[280px]"
                  onClick={() => navigate({ name: "search" })}
                >
                  <Search className="size-4" />
                  Search chats…
                </button>
                {bell}
                {newChat}
              </div>
            </header>
            <main className="vg-content">{children}</main>
          </div>
        </div>
      </div>
    );

  // Inbox stays under More, with its count.
  const tabs = [OVERVIEW, CHATS, PROJECTS, IRGATS];
  return (
    <div className="vg-app relative overflow-hidden">
      <div className="contents" inert={inert || !!overlay}>
        <header className="vg-topbar">
          <div className="flex min-w-0 items-center gap-2.5">
            <BrandMark className="size-[26px] rounded-[8px]" />
            <span className="truncate text-[17px] font-semibold tracking-[-0.02em] text-(--ig-ink)">
              {title}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {bell}
            <button
              className="ig-primary web-press w-9 px-0"
              aria-label="New chat"
              onClick={onNewChat}
            >
              <Plus className="size-[18px]" strokeWidth={2.2} />
            </button>
          </div>
        </header>
        <main className="vg-content">{children}</main>
        <nav className="vg-tabbar" aria-label="Pages">
          {tabs.map((item) => (
            <button
              key={item.id}
              className="vg-tab web-press"
              aria-current={item.on(screen) ? "page" : undefined}
              onClick={item.go}
            >
              <item.Icon />
              {item.label}
              {item.count && counts[item.count] ? (
                <span className="ig-count">{counts[item.count]}</span>
              ) : null}
            </button>
          ))}
          <button
            className="vg-tab web-press"
            aria-current={
              !tabs.some((item) => item.on(screen)) && screen.name !== "chat"
                ? "page"
                : undefined
            }
            aria-expanded={more}
            onClick={() => setMore(true)}
          >
            <Menu />
            More
          </button>
        </nav>
      </div>
      {more ? (
        <div
          className="vg-more"
          role="dialog"
          aria-modal="true"
          aria-label="All pages"
        >
          <div className="vg-more-scrim" onClick={() => setMore(false)} />
          <div className="vg-more-panel">
            <div className="vg-grabber" />
            {/* The tab bar's pages are not repeated here. */}
            <NavGroups screen={screen} counts={counts} hide={tabs} />
            <div className="vg-group">
              <p className="ig-section-label">Mac</p>
              <button
                className="vg-nav"
                onClick={() => openSheet({ name: "services" })}
              >
                <Monitor />
                Your Mac
                <span className="ml-auto truncate text-[12.5px] text-(--ig-faint)">
                  {macLabel}
                </span>
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {overlay}
    </div>
  );
}

function NavGroups({
  screen,
  counts,
  hide = [],
}: {
  screen: Screen;
  counts: Counts;
  hide?: Item[];
}) {
  return GROUPS.map((group) => {
    const items = group.items.filter((item) => !hide.includes(item));
    return items.length ? (
      <div className="vg-group" key={group.label}>
        <p className="ig-section-label">{group.label}</p>
        {items.map((item) => {
          const count = item.count ? counts[item.count] : 0;
          return (
            <button
              key={item.id}
              className="vg-nav"
              aria-current={item.on(screen) ? "page" : undefined}
              onClick={item.go}
            >
              <item.Icon />
              {item.label}
              {count ? (
                <span
                  className="vg-badge"
                  data-tone={item.count === "needsYou" ? "warn" : undefined}
                >
                  {count}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
    ) : null;
  });
}
