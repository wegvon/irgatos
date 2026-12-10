import type { ComponentProps } from "react";
import type { findProjectTerminal } from "../../features/projects/model/projectTerminal";
import type { Session } from "../../features/sessions/model/session";
import { SessionPane } from "../../features/sessions/ui/SessionPane";
import { DockHostSlot } from "../../features/terminal/ui/DockHostSlot";
import {
  chatDockItem,
  revealDockedSurface,
} from "../../features/workspace/model/surfaceDock";
import type { useDockLayout } from "../hooks/useDockLayout";
import type { useIrgatOverviewPanels } from "../hooks/useIrgatOverviewPanels";
import { FreeChatView } from "../lazySurfaces";
import { UsageFooter } from "../shell/UsageFooter";
import { ChatInPanelNotice } from "./ChatPlacementNotices";
import type { FreeChatListProps, SharedSessionPaneProps } from "./dockedSurface";

type ChatProps = ComponentProps<typeof FreeChatView>;
type FooterProps = ComponentProps<typeof UsageFooter>;

export type FreeChatPageProps = {
  freeChatListProps: FreeChatListProps;
  freeChatId: string | undefined;
  freeChat: Session | undefined;
  freeChatInPanel: boolean;
  withSidePanes: ReturnType<typeof useIrgatOverviewPanels>["withSidePanes"];
  sessionPaneProps: SharedSessionPaneProps;
  projectTerminalFocused: boolean;
  sidePaneFocusId: string | null;
  composerFocused: boolean;
  composerFocusToken: number;
  usageProviders: FooterProps["providers"];
  freeChatUsage: FooterProps["session"];
  onSelectProviderAccount: FooterProps["onSelectAccount"];
  openSettings: (section: "providers", anchor: string) => void;
  viewTerminalFooterProps: ReturnType<typeof useDockLayout>["viewTerminalFooterProps"];
  browserOpen: boolean;
  onToggleBrowser: FooterProps["onToggleBrowser"];
  browserMounted: boolean;
  browserHost: HTMLElement;
  currentViewDock: { kind: string };
  currentProjectDock: ReturnType<typeof findProjectTerminal>;
  chatDockHost: (projectPath: string) => HTMLElement;
  projectRailOpen: boolean;
  compactProjectRail: boolean;
  compactRailActive: boolean;
  setChatViewOpen: (open: boolean) => void;
  onToggleSidebar: ChatProps["onToggleSidebar"];
  openFreeChat: ChatProps["onSelect"];
  onOpenBeside: (id: string) => unknown;
  onNewChatBeside: ChatProps["onNewChatBeside"];
};

/** The full-size Chat page: the chat list, or the open chat with its footer. */
export function FreeChatPage(props: FreeChatPageProps) {
  const {
    freeChatListProps, freeChatId, freeChat, freeChatInPanel, withSidePanes,
    sessionPaneProps, projectTerminalFocused, sidePaneFocusId, composerFocused,
    composerFocusToken, usageProviders, freeChatUsage, onSelectProviderAccount,
    openSettings, viewTerminalFooterProps, browserOpen, onToggleBrowser, browserMounted,
    browserHost, currentViewDock, currentProjectDock, chatDockHost, projectRailOpen,
    compactProjectRail, compactRailActive, setChatViewOpen, onToggleSidebar, openFreeChat,
    onOpenBeside, onNewChatBeside,
  } = props;
  return (
    <FreeChatView
      {...freeChatListProps}
      activeId={freeChatId}
      pane={
        freeChat && freeChatInPanel ? (
          <ChatInPanelNotice
            onShow={() =>
              revealDockedSurface(chatDockItem(freeChat.id))
            }
          />
        ) : freeChat
          ? withSidePanes(
              <SessionPane
                {...sessionPaneProps}
                key={freeChat.id}
                session={freeChat}
                visible
                focused={!projectTerminalFocused && !sidePaneFocusId}
                inSplit={false}
                composerFocused={
                  composerFocused &&
                  !projectTerminalFocused &&
                  !sidePaneFocusId
                }
                composerFocusToken={composerFocusToken}
                onSecondOpinion={undefined}
                onHandoff={undefined}
              />,
              freeChat.id,
              true,
            )
          : undefined
      }
      footer={
        freeChat ? (
          <UsageFooter
              hideUsage
              providers={usageProviders}
            session={freeChatUsage}
            adhd={{ session: freeChat }}
            project={freeChat.cwd}
            onSelectAccount={onSelectProviderAccount}
            onManageAccounts={() =>
              openSettings("providers", "provider-accounts")
            }
            {...viewTerminalFooterProps}
            browserOpen={browserOpen}
            onToggleBrowser={onToggleBrowser}
          />
        ) : undefined
      }
      aside={
        freeChat && browserMounted ? (
          <DockHostSlot host={browserHost} className="contents" />
        ) : undefined
      }
      dock={
        freeChat &&
        currentViewDock.kind === "chat" &&
        currentProjectDock?.open ? (
          <DockHostSlot
            host={chatDockHost(currentProjectDock.projectPath)}
            height={currentProjectDock.size}
          />
        ) : undefined
      }
      besideRail={projectRailOpen || compactProjectRail}
      compactRail={compactRailActive}
      onClose={() => setChatViewOpen(false)}
      onToggleSidebar={onToggleSidebar}
      onSelect={openFreeChat}
      onOpenBeside={(id) => void onOpenBeside(id)}
      onNewChatBeside={onNewChatBeside}
    />
  );
}
