import { useState, useSyncExternalStore } from "react";
import type { SidebarProps } from "../../../app/shell/sidebar/sidebarProps";
import { SidebarUpdateFooter } from "../../../app/shell/SidebarUpdate";
import { TabVisitNav } from "../../../app/shell/TitleBar";
import { IS_MAC, MOD } from "../../../platform/tauri/platform";
import { ChevronDown, ChevronUp, Palette, Plus, Search, Settings } from "../../../shared/ui/icons";
import {
  applyThemePreference,
  loadThemePreference,
  saveThemePreference,
  SCHEME_CHANGE_EVENT,
  type SidebarTabId,
  type ThemePreference,
} from "../../settings/model/appearance";
import { ChatList } from "../../freechat/ui/ChatList";
import { AbotixSidebarIrgats } from "./AbotixSidebarIrgats";
import { AbotixSidebarNav } from "./AbotixSidebarNav";
import { SidebarSection } from "./AbotixSidebarParts";
import { AbotixSidebarProjects } from "./AbotixSidebarProjects";

export type AbotixSidebarProps = SidebarProps & {
  /** The Sessions / Explorer / Changes panel beside this sidebar. */
  panel: { open: boolean; tab: SidebarTabId; onShow: (tab: SidebarTabId) => void };
};

const THEME_NEXT: Record<ThemePreference, ThemePreference> = { light: "dark", dark: "system", system: "light" };
const THEME_LABEL: Record<ThemePreference, string> = { light: "Light", dark: "Dark", system: "System" };

/** Settings applies a theme just before saving it; read it once both are done. */
function subscribeScheme(onChange: () => void): () => void {
  const listener = () => queueMicrotask(onChange);
  window.addEventListener(SCHEME_CHANGE_EVENT, listener);
  return () => window.removeEventListener(SCHEME_CHANGE_EVENT, listener);
}

/** Eight chats show at first; the rest wait behind "Show all". */
const FIRST_CHATS = 8;

/**
 * The Abotix look's one roomy sidebar, in place of the icon strip, the
 * Irgats and the Projects columns. Every row calls the same handler the
 * other looks' rails call; nothing here keeps state of its own but folds.
 */
export function AbotixSidebar(props: AbotixSidebarProps) {
  const { chats } = props;
  const [allChats, setAllChats] = useState(false);
  const newChat = chats?.onNew ?? props.onOpenChat;
  const chatRows = chats ? (allChats ? chats.rows : chats.rows.slice(0, FIRST_CHATS)) : [];
  return (
    <aside className="abx-sb" aria-label="Sidebar" data-abotix-sidebar>
      {/* The compact title bar above already holds back / forward. */}
      {props.titleBarAbove ? null : (
        <div className="abx-sb-titlebar" data-abx-sb-titlebar data-tauri-drag-region="deep">
          {IS_MAC ? <div className="w-[70px] shrink-0" /> : null}
          <TabVisitNav
            canGoBack={props.canGoBack}
            canGoForward={props.canGoForward}
            onGoBack={props.onGoBack}
            onGoForward={props.onGoForward}
          />
        </div>
      )}
      <div className="abx-sb-top">
        <div className="abx-sb-brand">
          <span className="abx-sb-logo" aria-hidden />
          <b>Irgatos</b>
        </div>
        {props.onSearch ? (
          <button type="button" className="abx-sb-search" data-abx-sb-search onClick={props.onSearch}>
            <Search className="size-4" />
            <span className="abx-sb-ell">Search or run a command</span>
            <kbd>{MOD}K</kbd>
          </button>
        ) : null}
        {newChat ? (
          <button type="button" className="abx-btn-primary abx-sb-new" data-abx-sb-new onClick={newChat} title={props.chatShortcut}>
            <Plus className="size-4" />
            New chat
          </button>
        ) : null}
      </div>

      <div className="abx-sb-scroll">
        <AbotixSidebarNav {...props} />
        {props.irgats ? <AbotixSidebarIrgats irgats={props.irgats} /> : null}
        {props.onSelectProject ? (
          <AbotixSidebarProjects
            cwd={props.cwd}
            recents={props.recents}
            busyProjectPaths={props.busyProjectPaths}
            projectAlerts={props.projectAlerts}
            onSelectProject={props.onSelectProject}
            onOpenProject={props.onOpenProject}
            onRemoveProject={props.onRemoveProject}
            onOpenNotificationSettings={props.onOpenNotificationSettings}
            onNew={props.onNew}
            panel={props.panel}
          />
        ) : null}
        {chats ? (
          <SidebarSection id="chats" label="Chats" count={chats.rows.length} addLabel="New chat" onAdd={chats.onNew}>
            {/* The shared list: its right-click menu renames, pins, deletes, boards and opens beside. */}
            <ChatList {...chats} rows={chatRows} className="abx-sb-chats flex flex-col gap-px" />
            {chats.rows.length > FIRST_CHATS ? (
              <button type="button" className="abx-sb-row abx-sb-more" onClick={() => setAllChats(!allChats)}>
                {allChats ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
                <span>{allChats ? "Show less" : `Show all (${chats.rows.length - FIRST_CHATS} more)`}</span>
              </button>
            ) : null}
            {chats.rows.length ? null : <p className="abx-sb-empty">No chats yet</p>}
          </SidebarSection>
        ) : null}
      </div>

      <SidebarUpdateFooter update={props.updateNotice} onOpenWhatsNew={props.onOpenWhatsNew} onDismissUpdate={props.onDismissUpdate} />
      <div className="abx-sb-foot">
        <button type="button" className="abx-sb-tool" data-abx-sb-settings onClick={props.onOpenSettings}>
          <Settings className="size-4" />
          <span>Settings</span>
        </button>
        <AbotixThemeSwitch />
      </div>
    </aside>
  );
}

/** The footer's light / dark / system switch, shared with the Settings rail. */
export function AbotixThemeSwitch() {
  // Live with Settings: applying a theme anywhere fires the scheme event.
  const theme = useSyncExternalStore(subscribeScheme, loadThemePreference, loadThemePreference);
  const nextTheme = () => {
    const next = THEME_NEXT[theme];
    saveThemePreference(next);
    applyThemePreference(next);
  };
  return (
    <button
      type="button"
      className="abx-sb-tool"
      data-abx-sb-theme={theme}
      title="Switch light, dark or system theme"
      onClick={nextTheme}
    >
      <Palette className="size-4" />
      <span>{THEME_LABEL[theme]}</span>
    </button>
  );
}

/** Whether the Sessions / Explorer / Changes panel shows beside the Abotix sidebar. */
export function useAbotixWorkspacePanel(
  tab: SidebarTabId,
  setTab: (tab: SidebarTabId) => void,
  /** The app's own session-sidebar switch; each flip of it toggles the panel. */
  toggleSignal?: boolean,
) {
  const [open, setOpen] = useState(false);
  // The title bar's sidebar toggle flips this; follow each flip, not its value,
  // so the panel still starts folded.
  const [seenSignal, setSeenSignal] = useState(toggleSignal);
  if (seenSignal !== toggleSignal) {
    setSeenSignal(toggleSignal);
    setOpen(!open);
  }
  // A second click on the panel's open tab folds it away again.
  const onShow = (next: SidebarTabId) => {
    setOpen(!(open && tab === next));
    setTab(next);
  };
  return { open, tab, onShow };
}
