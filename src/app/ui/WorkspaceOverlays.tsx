import type { useWorkspaceShortcuts } from "../hooks/useWorkspaceShortcuts";
import { AddRemoteProjectDialog } from "../../features/connections/ui/AddRemoteProjectDialog";
import { FilePicker } from "../../features/files/ui/FilePicker";
import { InboxResurfaceNotices } from "../../features/inbox/ui/InboxResurfaceNotices";
import type { useSessionReminders } from "../../features/notifications/hooks/useSessionReminders";
import { HarnessUpdateNotice } from "../../features/providers/ui/HarnessUpdateNotice";
import { ApprovalToasts } from "../../features/sessions/ui/ApprovalToasts";
import {
  DeleteSessionDialog,
  type SessionDeleteChoice,
} from "../../features/sessions/ui/DeleteSessionDialog";
import { ProviderSignInDialog } from "../../features/sessions/ui/ProviderSignInDialog";
import { ReminderNotices } from "../../features/sessions/ui/ReminderNotices";
import type { ProviderSignInRequest } from "../hooks/useProviderSignIn";
import { UpdateDialog } from "../shell/UpdateDialog";
import { WhatsNewDialog } from "../shell/WhatsNewDialog";
import type { ComponentProps } from "react";

type PickerProps = ComponentProps<typeof FilePicker>;
type ToastProps = ComponentProps<typeof ApprovalToasts>;

/** Where a corner notice sits: 12px down, below the shown notices above it. */
export function stackedNoticeTop(heightsAbove: readonly number[]) {
  return heightsAbove.reduce((top, height) => top + (height ? height + 8 : 0), 12);
}

export type WorkspaceOverlaysProps = {
  filePickerOpen: boolean;
  filePickerResetToken: number;
  filesCwd: PickerProps["cwd"];
  openFilePaths: PickerProps["openPaths"];
  filePickerInitialQuery: string;
  onOpenFile: PickerProps["onOpenFile"];
  actions: ReturnType<typeof useWorkspaceShortcuts>;
  setFilePickerOpen: (open: boolean) => void;
  sessionDeleteDialog:
    | {
        title: string;
        unusedWorktree?: string;
        resolve: (choice: SessionDeleteChoice) => void;
      }
    | undefined;
  setSessionDeleteDialog: (dialog: undefined) => void;
  reminderNoticesHeight: number;
  onOpenInbox: () => void;
  setInboxResurfaceHeight: (height: number) => void;
  inboxResurfaceHeight: number;
  setHarnessUpdateHeight: (height: number) => void;
  hiddenApprovalToasts: ToastProps["notices"];
  harnessUpdateHeight: number;
  onOpenApprovalSession: ToastProps["onFocusSession"];
  onApproval: ToastProps["onApproval"];
  onOpenFleet: ToastProps["onOpenFleet"];
  sessionReminders: ReturnType<typeof useSessionReminders>;
  openSettings: (section: "general", anchor: string) => void;
  setReminderNoticesHeight: (height: number) => void;
  whatsNewVersion: string | null;
  setWhatsNewVersion: (version: string | null) => void;
  onOpenWhatsNew: (version: string) => void;
  remoteProjectDialogOpen: boolean;
  setRemoteProjectDialogOpen: (open: boolean) => void;
  onSelectProject: (key: string) => void;
  providerSignInRequest: ProviderSignInRequest | null;
  setProviderSignInRequest: (request: null) => void;
};

/** The window's dialogs, the file picker and the stacked corner notices. */
export function WorkspaceOverlays(props: WorkspaceOverlaysProps) {
  const {
    filePickerOpen, filePickerResetToken, filesCwd, openFilePaths, filePickerInitialQuery,
    onOpenFile, actions, setFilePickerOpen, sessionDeleteDialog, setSessionDeleteDialog,
    reminderNoticesHeight, onOpenInbox, setInboxResurfaceHeight, inboxResurfaceHeight,
    setHarnessUpdateHeight, hiddenApprovalToasts, harnessUpdateHeight,
    onOpenApprovalSession, onApproval, onOpenFleet, sessionReminders, openSettings,
    setReminderNoticesHeight, whatsNewVersion, setWhatsNewVersion, onOpenWhatsNew,
    remoteProjectDialogOpen, setRemoteProjectDialogOpen, onSelectProject,
    providerSignInRequest, setProviderSignInRequest,
  } = props;
  return (
    <>
    {filePickerOpen ? (
      <FilePicker
        key={filePickerResetToken}
        open
        cwd={filesCwd}
        openPaths={openFilePaths}
        initialQuery={filePickerInitialQuery}
        onOpenFile={onOpenFile}
        onRunAction={(id) => {
          if (id === "reload") actions.current.onReload();
        }}
        onClose={() => setFilePickerOpen(false)}
      />
    ) : null}

    {sessionDeleteDialog && (
      <DeleteSessionDialog
        title={sessionDeleteDialog.title}
        unusedWorktree={sessionDeleteDialog.unusedWorktree}
        onClose={(choice) => {
          sessionDeleteDialog.resolve(choice);
          setSessionDeleteDialog(undefined);
        }}
      />
    )}
    <InboxResurfaceNotices
      topOffset={stackedNoticeTop([reminderNoticesHeight])}
      onOpenInbox={onOpenInbox}
      onHeightChange={setInboxResurfaceHeight}
    />
    <HarnessUpdateNotice
      topOffset={stackedNoticeTop([reminderNoticesHeight, inboxResurfaceHeight])}
      onHeightChange={setHarnessUpdateHeight}
    />
    <ApprovalToasts
      notices={hiddenApprovalToasts}
      topOffset={stackedNoticeTop([
        reminderNoticesHeight,
        inboxResurfaceHeight,
        harnessUpdateHeight,
      ])}
      onFocusSession={onOpenApprovalSession}
      onApproval={onApproval}
      onOpenFleet={onOpenFleet}
    />
    <ReminderNotices
      reminders={sessionReminders.due}
      error={sessionReminders.error}
      onOpen={sessionReminders.open}
      onSnooze={sessionReminders.schedule}
      onDismiss={sessionReminders.cancel}
      onRetry={sessionReminders.refresh}
      onOpenSettings={() => openSettings("general", "notifications")}
      onHeightChange={setReminderNoticesHeight}
    />
    {whatsNewVersion ? (
      <WhatsNewDialog
        version={whatsNewVersion}
        onClose={() => setWhatsNewVersion(null)}
      />
    ) : null}
    <UpdateDialog onOpenWhatsNew={onOpenWhatsNew} />
    {remoteProjectDialogOpen ? (
      <AddRemoteProjectDialog
        onCancel={() => setRemoteProjectDialogOpen(false)}
        onOpen={(key) => {
          setRemoteProjectDialogOpen(false);
          onSelectProject(key);
        }}
      />
    ) : null}
    {providerSignInRequest ? (
      <ProviderSignInDialog
        key={providerSignInRequest.key}
        harness={providerSignInRequest.harness}
        onClose={() => setProviderSignInRequest(null)}
      />
    ) : null}
    </>
  );
}
