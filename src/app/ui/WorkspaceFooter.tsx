import type { ComponentProps } from "react";
import type { findProjectTerminal } from "../../features/projects/model/projectTerminal";
import { isLocalProject } from "../../features/projects/model/recents";
import type { Session } from "../../features/sessions/model/session";
import { NO_USAGE_PROVIDERS } from "../controllers/workspaceLayoutController";
import type { useDockLayout } from "../hooks/useDockLayout";
import { UsageFooter } from "../shell/UsageFooter";

type FooterProps = ComponentProps<typeof UsageFooter>;

export type WorkspaceFooterProps = {
  chromeSurfaceOpen: boolean;
  irgatCovers: boolean;
  irgatViewSession: Session | undefined;
  viewTerminalFooterProps: ReturnType<typeof useDockLayout>["viewTerminalFooterProps"];
  browserOpen: boolean;
  onToggleBrowser: FooterProps["onToggleBrowser"];
  usageProviders: FooterProps["providers"];
  usageSession: FooterProps["session"];
  active: Session | undefined;
  projectCwd: string;
  onSelectProviderAccount: FooterProps["onSelectAccount"];
  openSettings: (section: "providers", anchor: string) => void;
  runningTerminals: FooterProps["terminals"];
  runningTerminalOpen: FooterProps["terminalOpen"];
  onToggleRunningTerminal: FooterProps["onToggleTerminal"];
  onNewTerminal: NonNullable<FooterProps["onNewTerminal"]>;
  onShowProjectTerminal: NonNullable<FooterProps["onShowTerminal"]>;
  currentProjectDock: ReturnType<typeof findProjectTerminal>;
};

/** The usage footer under the workspace, the Irgat's own while it is in front. */
export function WorkspaceFooter(props: WorkspaceFooterProps) {
  const {
    chromeSurfaceOpen, irgatCovers, irgatViewSession, viewTerminalFooterProps,
    browserOpen, onToggleBrowser, usageProviders, usageSession, active, projectCwd,
    onSelectProviderAccount, openSettings, runningTerminals, runningTerminalOpen,
    onToggleRunningTerminal, onNewTerminal, onShowProjectTerminal, currentProjectDock,
  } = props;
  return (
    chromeSurfaceOpen ? null : irgatCovers ? (
      // The Irgat's composer already shows its usage; its terminal
      // opens in the Irgat's own folder, beside the Irgat.
      <UsageFooter
          hideUsage
          providers={NO_USAGE_PROVIDERS}
        adhd={{ session: irgatViewSession }}
        {...viewTerminalFooterProps}
        browserOpen={browserOpen}
        onToggleBrowser={onToggleBrowser}
      />
    ) : (
      <UsageFooter
          hideUsage
          providers={usageProviders}
        session={usageSession}
        adhd={{ session: active }}
        project={active?.cwd ?? projectCwd}
        onSelectAccount={onSelectProviderAccount}
        onManageAccounts={() =>
          openSettings("providers", "provider-accounts")
        }
        terminals={runningTerminals}
        terminalOpen={runningTerminalOpen}
        onToggleTerminal={onToggleRunningTerminal}
        onNewTerminal={
          isLocalProject(projectCwd) ? onNewTerminal : undefined
        }
        onShowTerminal={
          isLocalProject(projectCwd)
            ? onShowProjectTerminal
            : undefined
        }
        projectTerminalActive={
          !!currentProjectDock &&
          currentProjectDock.pane.files.length > 0
        }
        browserOpen={browserOpen}
        onToggleBrowser={onToggleBrowser}
      />
    )
  );
}
