import type { ExplorerMenuItem } from "../../../features/files/ui/ExplorerMenu";
import type { SessionSummary } from "../../../features/sessions/data/sessionStore";
import {
  folderContaining,
  type SessionFolder,
} from "../../../features/sessions/model/sessionFolders";
import {
  formatReminderTime,
  type SessionReminder,
} from "../../../features/sessions/model/sessionReminders";
import { orderedSessionActionIds } from "../../../features/sessions/model/sessionSelection";
import { sessionReminderPresets } from "../../../features/sessions/ui/sessionReminderPresets";

export const FOLDER_MENU_ITEMS: ExplorerMenuItem[] = [
  { kind: "item", id: "rename", label: "Rename", shortcut: "F2" },
  { kind: "sep" },
  { kind: "item", id: "ungroup", label: "Ungroup" },
];

export type SessionMenuTarget = {
  /** The right-clicked session; absent while no menu is open. */
  sessionId?: string;
  sessionIds: string[];
  sessions: SessionSummary[];
  multiple: boolean;
  reminderTimes: number[];
  allPinned: boolean;
  allArchived: boolean;
  canRemoveFromFolders: boolean;
};

/** The sessions a context menu acts on: the clicked one, or the selection. */
export function sessionMenuTarget({
  sessionId,
  selectedSessionIds,
  navigationIds,
  listedSessions,
  reminders,
  sessionFolders,
}: {
  sessionId?: string;
  selectedSessionIds: ReadonlySet<string>;
  navigationIds: readonly string[];
  listedSessions: readonly SessionSummary[];
  reminders: readonly SessionReminder[];
  sessionFolders: SessionFolder[];
}): SessionMenuTarget {
  const sessionIds = sessionId
    ? orderedSessionActionIds(sessionId, selectedSessionIds, navigationIds)
    : [];
  const sessions = sessionIds.flatMap((id) => {
    const session = listedSessions.find((entry) => entry.id === id);
    return session ? [session] : [];
  });
  const multiple = sessionIds.length > 1;
  const reminderTimes = [
    ...new Set(
      reminders
        .filter((reminder) => sessionIds.includes(reminder.sessionId))
        .map((reminder) => reminder.dueAt),
    ),
  ];
  const singleFolder =
    sessionIds.length === 1
      ? folderContaining(sessionFolders, sessionIds[0])
      : undefined;
  const anyFoldered = sessionIds.some((id) =>
    sessionFolders.some((folder) => folder.sessionIds.includes(id)),
  );
  return {
    sessionId,
    sessionIds,
    sessions,
    multiple,
    reminderTimes,
    allPinned: sessions.length > 0 && sessions.every((session) => session.pinned),
    allArchived:
      sessions.length > 0 && sessions.every((session) => session.archived),
    canRemoveFromFolders: multiple ? anyFoldered : !!singleFolder,
  };
}

/** Items of a session context menu; each action shows only when wired. */
export function buildSessionMenuItems(
  target: SessionMenuTarget,
  {
    sessionFolders,
    boardSessionIds,
    canOpenBeside,
    canCancelReminders,
    canSetReminders,
    canPin,
    canRename,
    canLinkWorkItem,
    canShowOnBoard,
    canArchive,
    canDelete,
  }: {
    sessionFolders: SessionFolder[];
    boardSessionIds?: ReadonlySet<string>;
    canOpenBeside: boolean;
    canCancelReminders: boolean;
    canSetReminders: boolean;
    canPin: boolean;
    canRename: boolean;
    canLinkWorkItem: boolean;
    canShowOnBoard: boolean;
    canArchive: boolean;
    canDelete: boolean;
  },
): ExplorerMenuItem[] {
  const { multiple, sessions, sessionIds, reminderTimes } = target;
  return [
    ...(!multiple && canOpenBeside
      ? [
          { kind: "item" as const, id: "beside", label: "Open beside" },
          { kind: "sep" as const },
        ]
      : []),
    ...(canCancelReminders && reminderTimes.length > 0
      ? [
          {
            kind: "item" as const,
            id: "reminder:cancel",
            label: "Cancel reminder",
            description:
              reminderTimes.length === 1
                ? formatReminderTime(reminderTimes[0])
                : "Multiple reminder times",
          },
          { kind: "sep" as const },
        ]
      : []),
    ...(canPin
      ? [
          {
            kind: "item" as const,
            id: "pin",
            label: target.allPinned ? "Unpin" : "Pin",
          },
        ]
      : []),
    ...(!multiple && canRename
      ? [
          {
            kind: "item" as const,
            id: "rename",
            label: "Rename",
            shortcut: "F2",
          },
        ]
      : []),
    ...(!multiple
      ? [
          {
            kind: "item" as const,
            id: "copy-session-id",
            label: "Copy session ID",
            submenu: [
              {
                kind: "item" as const,
                id: "copy-harness-session-id",
                label: "Harness session ID",
                disabled: !sessions[0]?.providerSessionId,
              },
              {
                kind: "item" as const,
                id: "copy-irgat-session-id",
                label: "Irgatos session ID",
              },
            ],
          },
        ]
      : []),
    ...(!multiple && canLinkWorkItem
      ? [
          {
            kind: "item" as const,
            id: "link-work-item",
            label: sessions[0]?.linkedWorkItem
              ? "Edit GitHub issue or PR link…"
              : "Link GitHub issue or PR…",
          },
        ]
      : []),
    ...(!multiple && canShowOnBoard && target.sessionId
      ? [
          {
            kind: "item" as const,
            id: "board",
            label: boardSessionIds?.has(target.sessionId)
              ? "Show on board"
              : "Add to board",
          },
        ]
      : []),
    {
      kind: "item",
      id: "reminder",
      label: "Remind me",
      disabled: !canSetReminders,
      submenu: sessionReminderPresets(),
    },
    { kind: "sep" as const },
    { kind: "item" as const, id: "folder-new", label: "New folder" },
    ...(sessionFolders.length > 0 ? [{ kind: "sep" as const }] : []),
    ...sessionFolders.map((folder) => ({
      kind: "item" as const,
      id: `folder-add:${folder.id}`,
      label: `Add to ${folder.name}`,
      checked:
        sessionIds.length > 0 &&
        sessionIds.every((sessionId) => folder.sessionIds.includes(sessionId)),
    })),
    ...(target.canRemoveFromFolders
      ? [
          {
            kind: "item" as const,
            id: "folder-remove",
            label: multiple ? "Remove from folders" : "Remove from folder",
          },
        ]
      : []),
    ...(canArchive || canDelete
      ? [
          { kind: "sep" as const },
          ...(canArchive
            ? [
                {
                  kind: "item" as const,
                  id: "archive",
                  label: target.allArchived ? "Unarchive" : "Archive",
                },
              ]
            : []),
          ...(canDelete
            ? [
                {
                  kind: "item" as const,
                  id: "delete",
                  label: "Delete",
                  shortcut: "⌫",
                  danger: true,
                },
              ]
            : []),
        ]
      : []),
  ];
}
