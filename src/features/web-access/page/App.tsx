import { useEffect, useRef, useState, type ReactNode } from "react";
import type { IdeasState } from "../../ideas/model/ideas";
import type { WebIrgats, WebOverview, WebServices } from "../model/protocol";
import type { WebInbox } from "../model/protocol";
import { SignedOut, onSignedOut, read, usePoll } from "./client";
import { clearSettledBanners, resyncPush } from "./push";
import { decisionKey } from "../../notifications/model/decisionUrgency";
import { useStableValue } from "../../../shared/hooks/useStableValue";
import { navigate, openSheet, useRoute, type Screen } from "./route";
import { applyAppearance, useMediaQuery } from "./theme";
import { ChatView } from "./ui/ChatView";
import { ChatRow } from "./ui/ChatRow";
import { History } from "./ui/History";
import { Drawer, startNewChat } from "./ui/Drawer";
import { Home } from "./ui/Home";
import { Chats, allEntries } from "./ui/Chats";
import { IdeaDetail } from "./ui/IdeaDetail";
import { Ideas } from "./ui/Ideas";
import {
  WORKSPACE_SCREENS,
  WorkspaceScreen,
  isWorkspaceScreen,
} from "./ui/Workspace";
import { Irgats } from "./ui/Irgats";
import { Login } from "./ui/Login";
import { MailList, MailThreadView } from "./ui/Mail";
import { NewChat } from "./ui/NewChat";
import {
  MacIcon,
  ServicesChip,
  ServicesSheet,
  macSummary,
  macTone,
} from "./ui/Services";
import { ProjectsScreen } from "./ui/Projects";
import { VigilProjects } from "./vigil/VigilProjects";
import { VigilIrgats } from "./vigil/VigilIrgats";
import { useLook } from "./vigil/look";
import { VigilChats } from "./vigil/VigilChats";
import { VigilFrame } from "./vigil/VigilFrame";
import { VigilHome } from "./vigil/VigilHome";
import { Sheet } from "./ui/Sheet";
import { SwipeBack } from "./ui/SwipeBack";
import { Today } from "./ui/Today";
import { Agents } from "./ui/Agents";
import { Goals } from "./ui/Goals";
import { AutomationDetail, Automations } from "./ui/Automations";
import { IrgatDetail } from "./ui/IrgatDetail";
import { Inbox, InboxItemSheet, inboxBadge } from "./ui/Inbox";
import { SearchScreen } from "./ui/Search";
import { UsageSection } from "./ui/Usage";
import {
  Brand,
  IconBadge,
  NeedsYouButton,
  RoundButton,
  primaryButton,
  useNow,
} from "./ui/parts";
import {
  Bot,
  CircleDot,
  Folder,
  FolderTree,
  Idea,
  Inbox as InboxIcon,
  Mail,
  Menu,
  MessageSquare,
  PanelLeft,
  PenLine,
  Plus,
  Radar,
  Search,
  WifiOff,
  X,
  Zap,
} from "../../../shared/ui/icons";
import { FLEET_BUCKET_LABEL, FLEET_BUCKETS } from "../../fleet/model/fleet";

/** The last screen under an open chat or mail, filter included, to go back to. */
type Tab = Exclude<Screen, { name: "chat" | "mailThread" }>;

/** A chat or a mail thread opens over the list it came from. */
const isTab = (screen: Screen): screen is Tab =>
  screen.name !== "chat" && screen.name !== "mailThread";

const SIDEBAR_KEY = "irgatos.web.sidebar";

function storedSidebar(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_KEY) !== "closed";
  } catch {
    return true;
  }
}

/** The open approvals and questions: on Today, or the phone's start. */
function showNeedsYou(wide: boolean) {
  navigate({ name: wide ? "today" : "home" });
  window.setTimeout(
    () =>
      document
        .getElementById("needs-you")
        ?.scrollIntoView({ behavior: "smooth", block: "start" }),
    80,
  );
}

/**
 * The browser page: on the phone, chat first under 768px (what waits on you
 * above a composer, everything else in a menu from the left); on the iPad a
 * sidebar next to the open screen. Both read the same live data.
 */
export function WebApp({ triedToken }: { triedToken: boolean }) {
  const [signedOut, setSignedOut] = useState(false);
  const wide = useMediaQuery("(min-width: 768px)");
  const { route, screen, sheet, closeSheet } = useRoute();
  const [last, setLast] = useState<Tab>(() =>
    isTab(screen)
      ? screen
      : screen.name === "mailThread"
        ? { name: "mail" }
        : { name: "home" },
  );
  const [menu, setMenu] = useState(false);
  const edge = useRef<number | null>(null);
  // Any move, from the menu or a link, closes it.
  useEffect(() => setMenu(false), [route]);
  const tab = last.name;
  const [sidebar, setSidebar] = useState(storedSidebar);
  const toggleSidebar = () =>
    setSidebar((open) => {
      try {
        localStorage.setItem(SIDEBAR_KEY, open ? "closed" : "open");
      } catch {
        // private mode
      }
      return !open;
    });

  useEffect(() => onSignedOut(() => setSignedOut(true)), []);
  useEffect(() => {
    if (isTab(screen)) setLast(screen);
  }, [screen]);

  const live = !signedOut;
  const overview = usePoll(
    live ? "overview" : null,
    () => read<WebOverview>("overview"),
    () => 3000,
  );
  const services = usePoll(
    live ? "services" : null,
    () => read<WebServices>("services"),
    () => 60_000,
  );
  // Today counts ideas too, so the board stays loaded, just polled slower.
  const ideasOpen = screen.name === "ideas" || sheet?.name === "idea";
  const ideas = usePoll(
    live ? "ideas" : null,
    () => read<IdeasState>("ideas"),
    () => (ideasOpen ? 10_000 : 30_000),
  );
  const irgats = usePoll(
    live ? "irgats" : null,
    () => read<WebIrgats>("irgats"),
    () => (screen.name === "irgats" ? 3000 : 15_000),
  );
  // The menu badges what needs action; the Mac caches the list for 2 minutes.
  const inboxOpen = screen.name === "inbox" || sheet?.name === "inboxItem";
  const inbox = usePoll(
    live ? "inbox" : null,
    () => read<WebInbox>("inbox"),
    () => (inboxOpen ? 30_000 : 120_000),
  );
  const inboxCount = inboxBadge(inbox.data);
  // Re-registers the banner worker and reminds the Mac of this device.
  useEffect(() => {
    if (live) void resyncPush().catch(() => {});
  }, [live]);
  // Banners for requests settled since they arrived would ask for nothing.
  const pendingDecisions = (overview.data?.needsYou ?? [])
    .flatMap((entry) =>
      entry.requests.map((request) =>
        decisionKey(entry.sessionId, request.kind, request.requestId),
      ),
    )
    .join("\n");
  const overviewLoaded = overview.data != null;
  useEffect(() => {
    if (!overviewLoaded) return;
    void clearSettledBanners(
      new Set(pendingDecisions ? pendingDecisions.split("\n") : []),
    ).catch(() => {});
  }, [pendingDecisions, overviewLoaded]);
  const now = useNow(overview.data?.at);
  const connected = !overview.error;
  const needsYou = overview.data?.needsYou.length ?? 0;
  const mac = macTone(services.data?.services, connected);

  // Keeps its identity across polls until the Mac's theme actually changes.
  const vigil = useLook() === "vigil";
  const appearance = useStableValue(overview.data?.appearance);
  useEffect(() => {
    if (!appearance) return;
    applyAppearance(appearance);
    const scheme = window.matchMedia("(prefers-color-scheme: light)");
    const follow = () => applyAppearance(appearance);
    scheme.addEventListener("change", follow);
    return () => scheme.removeEventListener("change", follow);
    // `vigil` re-applies it: Vigil forces the light theme.
  }, [appearance, vigil]);

  useEffect(() => {
    document.title = needsYou ? `(${needsYou}) Irgatos` : "Irgatos";
    const badge = navigator as Navigator & {
      setAppBadge?: (count: number) => Promise<void>;
    };
    void badge.setAppBadge?.(needsYou).catch(() => {});
  }, [needsYou]);

  if (signedOut || overview.error instanceof SignedOut)
    return <Login invalid={triedToken} />;

  const bell = (
    <NeedsYouButton count={needsYou} onClick={() => showNeedsYou(wide)} />
  );
  const menuButton = (
    <button
      aria-label={needsYou ? `Menu, ${needsYou} waiting on you` : "Menu"}
      onClick={() => setMenu(true)}
      className="web-press relative flex size-10 shrink-0 items-center justify-center rounded-full text-(--ink) active:bg-content/8"
    >
      <Menu className="size-6" />
      {needsYou ? <Badge>{needsYou}</Badge> : null}
    </button>
  );
  const newChatButton = (
    <button
      aria-label="New chat"
      onClick={startNewChat}
      className="web-press flex size-10 shrink-0 items-center justify-center rounded-full text-(--ink) active:bg-content/8"
    >
      <PenLine className="size-[22px]" />
    </button>
  );
  // Vigil's top bar holds the status, bell and new chat already.
  const header = vigil ? null : wide ? (
    <>
      <span />
      <span className="flex items-center gap-2">
        <ServicesChip
          services={services.data?.services}
          connected={connected}
        />
        {bell}
      </span>
    </>
  ) : (
    <>
      <span className="-ml-2 flex items-center gap-1">
        {menuButton}
        <Brand />
      </span>
      <span className="-mr-2">{newChatButton}</span>
    </>
  );

  const newChatHere = sheet?.name === "new" && !wide;
  const sheetTitle =
    sheet?.name === "new"
      ? "New chat"
      : sheet?.name === "services"
        ? "Your Mac"
        : sheet?.name === "automation"
          ? "Automation"
          : sheet?.name === "irgat"
            ? "Irgat"
            : sheet?.name === "inboxItem"
              ? "Inbox"
              : "Idea";
  const sheetView =
    sheet && !newChatHere ? (
      <Sheet title={sheetTitle} wide={wide} onClose={closeSheet}>
        {sheet.name === "new" ? (
          <div className="h-[min(640px,calc(var(--app-height,100dvh)-200px))]">
            <NewChat owner={overview.data?.owner} />
          </div>
        ) : sheet.name === "automation" ? (
          <AutomationDetail id={sheet.id} now={now} onClose={closeSheet} />
        ) : sheet.name === "irgat" ? (
          <IrgatDetail id={sheet.id} onClose={closeSheet} />
        ) : sheet.name === "services" ? (
          <>
            <ServicesSheet
              services={services.data?.services}
              connected={connected}
              onChecked={(next) => services.mutate(() => ({ services: next }))}
            />
            <UsageSection />
          </>
        ) : sheet.name === "inboxItem" ? (
          <InboxItemSheet id={sheet.id} now={now} onSeen={inbox.reload} />
        ) : (
          <IdeaDetail
            ideas={ideas.data}
            id={sheet.id}
            now={now}
            mutate={ideas.mutate}
            onClose={closeSheet}
          />
        )}
      </Sheet>
    ) : null;

  const tabView = (name: Tab["name"]) =>
    vigil && (name === "home" || name === "today") ? (
      <VigilHome overview={overview.data} now={now} onReload={overview.reload} />
    ) : vigil && name === "irgats" ? (
      <VigilIrgats irgats={irgats.data} />
    ) : vigil && name === "projects" ? (
      <VigilProjects overview={overview.data} now={now} />
    ) : vigil && name === "chats" ? (
      <VigilChats
        overview={overview.data}
        filter={last.name === "chats" ? last.filter : undefined}
        now={now}
      />
    ) : name === "inbox" || name === "search" ? (
      <div className={`web-scroll h-full ${wide ? "" : "pb-(--safe-bottom)"}`}>
        {name === "inbox" ? (
          <Inbox
            inbox={inbox.data}
            error={inbox.error}
            reload={inbox.reload}
            header={header}
            wide={wide}
            now={now}
          />
        ) : (
          <SearchScreen header={header} now={now} wide={wide} />
        )}
      </div>
    ) : name === "home" && !wide ? (
      <Home
        overview={overview.data}
        now={now}
        onReload={overview.reload}
        header={
          <header className="grid h-14 shrink-0 grid-cols-[1fr_auto_1fr] items-center px-1.5 pt-(--safe-top) [box-sizing:content-box]">
            <span className="flex">{menuButton}</span>
            <Brand />
            <span className="flex justify-end">{newChatButton}</span>
          </header>
        }
      />
    ) : isWorkspaceScreen(name) ? (
      <WorkspaceScreen
        name={name}
        overview={overview.data}
        now={now}
        wide={wide}
        header={header}
      />
    ) : name === "ideas" ? (
      <Ideas
        ideas={ideas.data}
        mutate={ideas.mutate}
        now={now}
        wide={wide}
        header={header}
      />
    ) : (
      <div className={`web-scroll h-full ${wide ? "" : "pb-(--safe-bottom)"}`}>
        {name === "today" || name === "home" ? (
          <Today
            overview={overview.data}
            ideas={ideas.data}
            now={now}
            header={header}
            wide={wide}
          />
        ) : name === "projects" ? (
          <ProjectsScreen header={header} wide={wide} />
        ) : name === "irgats" ? (
          <Irgats irgats={irgats.data} header={header} wide={wide} />
        ) : name === "mail" ? (
          <MailList header={header} wide={wide} now={now} />
        ) : name === "goals" ? (
          <Goals header={header} wide={wide} now={now} />
        ) : name === "agents" ? (
          <Agents header={header} wide={wide} now={now} />
        ) : name === "automations" ? (
          <Automations header={header} wide={wide} now={now} />
        ) : (
          <Chats
            overview={overview.data}
            filter={last.name === "chats" ? last.filter : undefined}
            now={now}
            header={header}
            wide={wide}
          />
        )}
      </div>
    );

  const banner =
    overview.error && overview.data ? (
      <div className="pointer-events-none fixed inset-x-0 top-[calc(var(--safe-top)+10px)] z-40 flex justify-center px-4">
        <div className="glass-float web-pop-in inline-flex max-w-md items-center gap-2 rounded-full py-1.5 pl-1.5 pr-4 text-[13.5px] font-semibold text-(--ink)">
          <IconBadge tone="amber" size="size-7">
            <WifiOff className="size-4" />
          </IconBadge>
          <span className="truncate">{overview.error.message} Retrying…</span>
        </div>
      </div>
    ) : null;

  if (overview.error && !overview.data)
    return (
      <div className="flex h-full items-center justify-center px-6">
        <div className="glass web-pop-in flex max-w-[400px] flex-col items-center gap-3 rounded-[32px] px-7 py-9 text-center">
          <IconBadge tone="rose" size="size-14">
            <WifiOff className="size-7" />
          </IconBadge>
          <div className="mt-2 text-[21px] font-semibold tracking-[-0.02em] text-(--ink)">
            Can't reach your Mac
          </div>
          <div className="max-w-[34ch] text-[15px] leading-snug text-(--ink-2)">
            {overview.error.message} Check that Irgatos is open on the Mac and
            that this device is on your Tailscale network.
          </div>
          <button className={`${primaryButton} mt-3`} onClick={overview.reload}>
            Try again
          </button>
        </div>
      </div>
    );

  const wideMain =
    screen.name === "chat" ? (
      <ChatView
        key={screen.id}
        id={screen.id}
        wide
        onBack={() => navigate(last)}
      />
    ) : screen.name === "mailThread" ? (
      <MailThreadView
        key={screen.id}
        id={screen.id}
        wide
        onBack={() => navigate(last)}
      />
    ) : (
      tabView(screen.name)
    );
  const chatOpen = screen.name === "chat" || screen.name === "mailThread";
  /** On the phone an open chat, mail or new chat covers the screens. */
  const phoneOverlay = (
    <>
      {chatOpen ? (
        <SwipeBack onBack={() => navigate(last)}>
          {screen.name === "chat" ? (
            <ChatView
              key={screen.id}
              id={screen.id}
              wide={false}
              onBack={() => navigate(last)}
            />
          ) : (
            <MailThreadView
              key={screen.id}
              id={screen.id}
              wide={false}
              onBack={() => navigate(last)}
            />
          )}
        </SwipeBack>
      ) : null}
      {newChatHere ? (
        <div className="web-page web-push-in absolute inset-0 z-30">
          <NewChat
            owner={overview.data?.owner}
            header={
              <header className="flex h-[60px] shrink-0 items-center gap-2 px-3 pt-(--safe-top) [box-sizing:content-box]">
                <RoundButton label="Close" onClick={closeSheet}>
                  <X className="size-5" strokeWidth={2.2} />
                </RoundButton>
                <div className="flex-1 text-center text-[16px] font-semibold tracking-[-0.01em] text-(--ink)">
                  New chat
                </div>
                <div className="size-10 shrink-0" />
              </header>
            }
          />
        </div>
      ) : null}
    </>
  );

  if (vigil)
    return (
      <>
        <VigilFrame
          wide={wide}
          screen={screen}
          counts={{ needsYou, inbox: inboxCount }}
          macLabel={macSummary(services.data?.services, connected)}
          inert={!!sheet}
          onNeedsYou={() => showNeedsYou(wide)}
          onNewChat={() => openSheet({ name: "new" })}
          overlay={wide || (!chatOpen && !newChatHere) ? undefined : phoneOverlay}
        >
          {wide ? wideMain : tabView(tab)}
        </VigilFrame>
        {banner}
        {sheetView}
      </>
    );

  if (wide)
    return (
      <div className="flex h-full pl-(--safe-left) pr-(--safe-right)">
        <div className="contents" inert={!!sheet}>
          {sidebar ? (
            <aside className="flex w-[300px] shrink-0 flex-col overflow-hidden border-r border-(--hairline) bg-content/[0.03] pb-(--safe-bottom) pt-(--safe-top) min-[1200px]:w-[330px]">
              <div className="flex h-16 shrink-0 items-center gap-2 pl-5 pr-3">
                <Brand />
                <button
                  aria-label="Hide sidebar"
                  onClick={toggleSidebar}
                  className="web-press ml-auto flex size-10 items-center justify-center rounded-full text-(--ink-2) active:bg-content/8"
                >
                  <PanelLeft className="size-5" />
                </button>
              </div>
              <nav className="flex shrink-0 flex-col gap-1 px-3">
                <NavItem
                  icon={<Radar className="size-5" />}
                  label="Today"
                  on={screen.name === "today" || screen.name === "home"}
                  count={needsYou}
                  onClick={() => navigate({ name: "today" })}
                />
                <NavItem
                  icon={<MessageSquare className="size-5" />}
                  label="Chats"
                  on={screen.name === "chats"}
                  onClick={() => navigate({ name: "chats" })}
                />
                <NavItem
                  icon={<Bot className="size-5" />}
                  label="Irgats"
                  on={screen.name === "irgats"}
                  onClick={() => navigate({ name: "irgats" })}
                />
                <NavItem
                  icon={<Idea className="size-5" />}
                  label="Ideas"
                  on={screen.name === "ideas"}
                  onClick={() => navigate({ name: "ideas" })}
                />
                <NavItem
                  icon={<InboxIcon className="size-5" />}
                  label="Inbox"
                  on={screen.name === "inbox"}
                  count={inboxCount}
                  onClick={() => navigate({ name: "inbox" })}
                />
                <NavItem
                  icon={<Search className="size-5" />}
                  label="Search"
                  on={screen.name === "search"}
                  onClick={() => navigate({ name: "search" })}
                />
                <NavItem
                  icon={<Mail className="size-5" />}
                  label="Mail"
                  on={screen.name === "mail" || screen.name === "mailThread"}
                  onClick={() => navigate({ name: "mail" })}
                />
                <NavItem
                  icon={<CircleDot className="size-5" />}
                  label="Goals"
                  on={screen.name === "goals"}
                  onClick={() => navigate({ name: "goals" })}
                />
                <NavItem
                  icon={<FolderTree className="size-5" />}
                  label="Agents"
                  on={screen.name === "agents"}
                  onClick={() => navigate({ name: "agents" })}
                />
                <NavItem
                  icon={<Zap className="size-5" />}
                  label="Automations"
                  on={screen.name === "automations"}
                  onClick={() => navigate({ name: "automations" })}
                />
                {WORKSPACE_SCREENS.map((entry) => (
                  <NavItem
                    key={entry.name}
                    icon={<entry.Icon className="size-5" />}
                    label={entry.label}
                    on={screen.name === entry.name}
                    onClick={() => navigate({ name: entry.name })}
                  />
                ))}
              </nav>
              <div className="shrink-0 px-3 pb-2 pt-4">
                <button
                  className={`${primaryButton} w-full`}
                  onClick={() => openSheet({ name: "new" })}
                >
                  <Plus className="size-[18px]" strokeWidth={2.4} />
                  New chat
                </button>
              </div>
              <div className="web-scroll min-h-0 flex-1 px-2 pb-4 pt-2">
                {overview.data
                  ? FLEET_BUCKETS.map((bucket) =>
                      overview.data![bucket].length ? (
                        <div key={bucket} className="mt-3 first:mt-0">
                          <div className="px-3 pb-1 text-[12.5px] font-semibold text-(--ink-3)">
                            {FLEET_BUCKET_LABEL[bucket]}
                          </div>
                          {overview.data![bucket].map((entry) => (
                            <ChatRow
                              key={entry.sessionId}
                              entry={entry}
                              now={now}
                              selected={
                                screen.name === "chat" &&
                                screen.id === entry.sessionId
                              }
                            />
                          ))}
                        </div>
                      ) : null,
                    )
                  : null}
                {overview.data && !allEntries(overview.data).length ? (
                  <div className="px-3 py-6 text-[14px] text-(--ink-3)">
                    No chats are open on your Mac.
                  </div>
                ) : null}
                <History
                  active
                  query=""
                  now={now}
                  selected={screen.name === "chat" ? screen.id : undefined}
                />
              </div>
              <div className="shrink-0 border-t border-(--hairline) p-2">
                <button
                  onClick={() => navigate({ name: "projects" })}
                  className="web-press flex h-11 w-full items-center gap-3 rounded-[12px] px-3.5 text-[15px] font-medium text-(--ink-2) active:bg-content/8"
                >
                  <Folder className="size-5" />
                  Projects
                </button>
                <button
                  onClick={() => openSheet({ name: "services" })}
                  className="web-press flex h-11 w-full items-center gap-3 rounded-[12px] px-3.5 text-[15px] font-medium text-(--ink-2) active:bg-content/8"
                >
                  <MacIcon tone={mac} />
                  Your Mac
                  <span className="ml-auto truncate text-[13px] text-(--ink-3)">
                    {macSummary(services.data?.services, connected)}
                  </span>
                </button>
              </div>
            </aside>
          ) : (
            <aside className="flex w-[72px] shrink-0 flex-col items-center gap-1.5 border-r border-(--hairline) bg-content/[0.03] pb-[calc(var(--safe-bottom)+12px)] pt-[calc(var(--safe-top)+12px)]">
              <button
                aria-label="Show sidebar"
                onClick={toggleSidebar}
                className="web-press mb-1 flex size-11 items-center justify-center rounded-full text-(--ink-2) active:bg-content/8"
              >
                <PanelLeft className="size-5" />
              </button>
              <RailItem
                label="Today"
                on={screen.name === "today" || screen.name === "home"}
                badge={needsYou}
                onClick={() => navigate({ name: "today" })}
              >
                <Radar className="size-[22px]" />
              </RailItem>
              <RailItem
                label="Chats"
                on={screen.name === "chats"}
                onClick={() => navigate({ name: "chats" })}
              >
                <MessageSquare className="size-[22px]" />
              </RailItem>
              <RailItem
                label="Irgats"
                on={screen.name === "irgats"}
                onClick={() => navigate({ name: "irgats" })}
              >
                <Bot className="size-[22px]" />
              </RailItem>
              <RailItem
                label="Ideas"
                on={screen.name === "ideas"}
                onClick={() => navigate({ name: "ideas" })}
              >
                <Idea className="size-[22px]" />
              </RailItem>
              <RailItem
                label="Inbox"
                on={screen.name === "inbox"}
                badge={inboxCount}
                onClick={() => navigate({ name: "inbox" })}
              >
                <InboxIcon className="size-[22px]" />
              </RailItem>
              <RailItem
                label="Search"
                on={screen.name === "search"}
                onClick={() => navigate({ name: "search" })}
              >
                <Search className="size-[22px]" />
              </RailItem>
              <RailItem
                label="Mail"
                on={screen.name === "mail" || screen.name === "mailThread"}
                onClick={() => navigate({ name: "mail" })}
              >
                <Mail className="size-[22px]" />
              </RailItem>
              <RailItem
                label="Goals"
                on={screen.name === "goals"}
                onClick={() => navigate({ name: "goals" })}
              >
                <CircleDot className="size-[22px]" />
              </RailItem>
              <RailItem
                label="Agents"
                on={screen.name === "agents"}
                onClick={() => navigate({ name: "agents" })}
              >
                <FolderTree className="size-[22px]" />
              </RailItem>
              <RailItem
                label="Automations"
                on={screen.name === "automations"}
                onClick={() => navigate({ name: "automations" })}
              >
                <Zap className="size-[22px]" />
              </RailItem>
              {WORKSPACE_SCREENS.map((entry) => (
                <RailItem
                  key={entry.name}
                  label={entry.label}
                  on={screen.name === entry.name}
                  onClick={() => navigate({ name: entry.name })}
                >
                  <entry.Icon className="size-[22px]" />
                </RailItem>
              ))}
              <button
                aria-label="New chat"
                onClick={() => openSheet({ name: "new" })}
                className="primary-action web-press mt-2 flex size-12 items-center justify-center rounded-full"
              >
                <Plus className="size-[22px]" strokeWidth={2.2} />
              </button>
              <button
                aria-label="Your Mac"
                onClick={() => openSheet({ name: "services" })}
                className="web-press mt-auto flex size-11 items-center justify-center rounded-full text-(--ink-2) active:bg-content/8"
              >
                <MacIcon tone={mac} />
              </button>
            </aside>
          )}
          <main className="relative min-w-0 flex-1">
            {wideMain}
          </main>
        </div>
        {banner}
        {sheetView}
      </div>
    );

  return (
    <div className="relative h-full overflow-hidden pl-(--safe-left) pr-(--safe-right)">
      <div
        className="h-full"
        inert={chatOpen || !!sheet}
        // A swipe in from the left edge opens the menu, as in ChatGPT.
        onTouchStart={(event) => {
          const x = event.touches[0]?.clientX ?? 99;
          edge.current = !menu && x < 24 ? x : null;
        }}
        onTouchMove={(event) => {
          if (edge.current === null) return;
          if ((event.touches[0]?.clientX ?? 0) - edge.current > 50) {
            edge.current = null;
            setMenu(true);
          }
        }}
      >
        {tabView(tab)}
        <Drawer
          open={menu}
          onClose={() => setMenu(false)}
          overview={overview.data}
          now={now}
          mac={mac}
          macLabel={macSummary(services.data?.services, connected)}
          inbox={inboxCount}
        />
      </div>
      {phoneOverlay}
      {banner}
      {sheetView}
    </div>
  );
}

function Badge({ children }: { children: ReactNode }) {
  return (
    <span className="absolute right-0.5 top-0.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-amber-500 px-1 text-[11px] font-semibold tabular-nums text-black ring-2 ring-(--color-background-base)">
      {children}
    </span>
  );
}

function NavItem({
  icon,
  label,
  on,
  count = 0,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  on: boolean;
  count?: number;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      aria-current={on ? "page" : undefined}
      className={`web-press flex h-11 items-center gap-3 rounded-[12px] px-3.5 text-[16px] font-medium ${
        on ? "bg-selection text-(--ink)" : "text-(--ink-2) active:bg-content/8"
      }`}
    >
      <span className={on ? "text-(--ink)" : "text-(--ink-3)"}>{icon}</span>
      {label}
      {count ? (
        <span className="ml-auto flex h-5 min-w-5 items-center justify-center rounded-full bg-amber-500 px-1.5 text-[12px] font-semibold tabular-nums text-black">
          {count}
        </span>
      ) : null}
    </button>
  );
}

function RailItem({
  label,
  on,
  badge = 0,
  onClick,
  children,
}: {
  label: string;
  on: boolean;
  badge?: number;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      aria-label={label}
      aria-current={on ? "page" : undefined}
      onClick={onClick}
      className={`web-press relative flex size-12 items-center justify-center rounded-full ${
        on ? "bg-selection text-(--ink)" : "text-(--ink-2) active:bg-content/8"
      }`}
    >
      {children}
      {badge ? <Badge>{badge}</Badge> : null}
    </button>
  );
}
