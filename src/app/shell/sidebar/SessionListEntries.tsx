import type { MouseEvent as ReactMouseEvent, ReactNode, RefObject } from "react";
import { Clock, Pin, Plus } from "../../../shared/ui/icons";
import type { SessionSummary } from "../../../features/sessions/data/sessionStore";
import {
  folderShellFill,
  type SessionFolder,
  type SessionListEntry,
} from "../../../features/sessions/model/sessionFolders";
import type { useSortable } from "../../../shared/hooks/useSortable";
import { FolderRenameRow, FolderRow } from "./SessionFolders";
import { SessionListItem, type SessionInsertMotion } from "./SessionCardParts";

const REMINDERS_COLOR = "#f59e0b";

/** The session list: pinned and reminder groups, folders, then loose cards. */
export function SessionListEntries({
  entries,
  cwd,
  motion,
  renderSessionCard,
  searchNarrowed,
  busyIds,
  doneIds,
  approvalIds,
  folderSortable,
  visibleFolderIds,
  renamingFolderId,
  isSessionDrop,
  onToggleGroup,
  onToggleFolder,
  onCommitFolderRename,
  onCancelFolderRename,
  onStartFolderRename,
  onFolderContextMenu,
  onNewInFolder,
  hasMore,
  loadMoreRef,
}: {
  entries: SessionListEntry[];
  cwd: string;
  motion: RefObject<SessionInsertMotion>;
  renderSessionCard: (session: SessionSummary, compact?: boolean) => ReactNode;
  searchNarrowed: boolean;
  busyIds: ReadonlySet<string>;
  doneIds: ReadonlySet<string>;
  approvalIds: ReadonlySet<string>;
  folderSortable: ReturnType<typeof useSortable>;
  visibleFolderIds: string[];
  renamingFolderId: string | null;
  isSessionDrop: (kind: "folder" | "session", id: string) => boolean;
  onToggleGroup: (kind: "pinned" | "reminders", collapsed: boolean) => void;
  onToggleFolder: (folder: SessionFolder) => void;
  onCommitFolderRename: (folderId: string, name: string) => void;
  onCancelFolderRename: () => void;
  onStartFolderRename: (folderId: string) => void;
  onFolderContextMenu: (folderId: string, e: ReactMouseEvent<HTMLButtonElement>) => void;
  /** Absent when new sessions cannot be started. */
  onNewInFolder?: (folderId: string) => void;
  hasMore: boolean;
  loadMoreRef: RefObject<HTMLLIElement | null>;
}) {
  const groupStatus = (sessions: SessionSummary[]) => ({
    busy: sessions.some((session) => busyIds.has(session.id)),
    done: sessions.some((session) => doneIds.has(session.id)),
    needsApproval: sessions.some((session) => approvalIds.has(session.id)),
  });
  const compactCards = (sessions: SessionSummary[]) => (
    <ul className="flex flex-col gap-px p-1">
      {sessions.map((session) => (
        <SessionListItem
          key={session.id}
          session={session}
          cwd={cwd}
          motion={motion}
        >
          {renderSessionCard(session, true)}
        </SessionListItem>
      ))}
    </ul>
  );
  return (
    <ul data-session-list className="flex flex-col gap-0.5 p-1.5 pb-10">
      {entries.map((entry, index) => {
        if (entry.kind === "pinned" || entry.kind === "reminders") {
          const isReminders = entry.kind === "reminders";
          const expanded = searchNarrowed || !entry.collapsed;
          const beforeUngrouped = entries[index + 1]?.kind === "session";
          return (
            <li
              key={`${entry.kind}-sessions`}
              data-pinned-sessions={isReminders ? undefined : ""}
              data-reminder-sessions={isReminders ? "" : undefined}
              className={`relative ${
                expanded || beforeUngrouped ? "mb-1.5" : ""
              }`}
            >
              <div className="overflow-hidden rounded-md bg-content/5">
                <FolderRow
                  folder={
                    isReminders
                      ? { name: "Reminders", customColor: REMINDERS_COLOR }
                      : { name: "Pinned" }
                  }
                  sessions={entry.sessions}
                  expanded={expanded}
                  dropTarget={false}
                  {...groupStatus(entry.sessions)}
                  groupIcon={
                    isReminders ? (
                      <Clock className="size-3.5" strokeWidth={1.75} />
                    ) : (
                      <Pin className="size-3.5 text-content" strokeWidth={1.75} />
                    )
                  }
                  onToggle={() => {
                    if (searchNarrowed) return;
                    onToggleGroup(entry.kind, !entry.collapsed);
                  }}
                />
                {expanded ? compactCards(entry.sessions) : null}
              </div>
            </li>
          );
        }
        if (entry.kind === "folder") {
          const expanded = searchNarrowed || !entry.folder.collapsed;
          const shellFill = folderShellFill(
            entry.folder.colorIndex,
            entry.folder.customColor,
          );
          const folderIndex = visibleFolderIds.indexOf(entry.folder.id);
          const beforeUngrouped = entries[index + 1]?.kind === "session";
          const draggingFolder = folderSortable.draggingId === entry.folder.id;
          const showFolderDropStart =
            folderSortable.draggingId &&
            folderSortable.toIndex === folderIndex &&
            folderSortable.fromIndex !== null &&
            folderSortable.toIndex < folderSortable.fromIndex;
          const showFolderDropEnd =
            folderSortable.draggingId &&
            folderSortable.toIndex === folderIndex &&
            folderSortable.fromIndex !== null &&
            folderSortable.toIndex > folderSortable.fromIndex;
          return (
            <li
              key={entry.folder.id}
              ref={(el) => folderSortable.setItemRef(entry.folder.id, el)}
              data-session-folder={entry.folder.id}
              className={`relative ${
                expanded || beforeUngrouped ? "mb-1.5" : ""
              } ${draggingFolder ? "opacity-40" : ""}`}
            >
              {showFolderDropStart ? (
                <div className="pointer-events-none absolute inset-x-1 top-0 z-20 h-0.5 rounded-full bg-accent" />
              ) : null}
              {showFolderDropEnd ? (
                <div className="pointer-events-none absolute inset-x-1 bottom-0 z-20 h-0.5 rounded-full bg-accent" />
              ) : null}
              <div
                className={`overflow-hidden rounded-md ${
                  shellFill ? "" : "bg-content/5"
                }`}
                style={shellFill ? { background: shellFill } : undefined}
              >
                {renamingFolderId === entry.folder.id ? (
                  <FolderRenameRow
                    folder={entry.folder}
                    memberCount={entry.sessions.length}
                    dropTarget={isSessionDrop("folder", entry.folder.id)}
                    onCommit={(name) => onCommitFolderRename(entry.folder.id, name)}
                    onCancel={onCancelFolderRename}
                  />
                ) : (
                  <FolderRow
                    folder={entry.folder}
                    sessions={entry.sessions}
                    expanded={expanded}
                    dropTarget={isSessionDrop("folder", entry.folder.id)}
                    {...groupStatus(entry.sessions)}
                    onPointerDown={(event) =>
                      folderSortable.onItemPointerDown(entry.folder.id, event)
                    }
                    onToggle={() => {
                      if (folderSortable.consumeClick()) return;
                      if (searchNarrowed) return;
                      onToggleFolder(entry.folder);
                    }}
                    onContextMenu={(event) =>
                      onFolderContextMenu(entry.folder.id, event)
                    }
                    onRename={() => onStartFolderRename(entry.folder.id)}
                  />
                )}
                {expanded ? (
                  <>
                    {compactCards(entry.sessions)}
                    {onNewInFolder ? (
                      <div className="border-t border-stroke p-1">
                        <button
                          type="button"
                          data-no-drag
                          data-tauri-drag-region="false"
                          title="New session"
                          aria-label="New session"
                          onClick={() => onNewInFolder(entry.folder.id)}
                          className="relative flex w-full items-center gap-1 rounded-md border border-transparent px-2.5 py-1.5 text-left text-content/45 hover:bg-content/10 hover:text-content"
                        >
                          <Plus className="size-3 shrink-0" strokeWidth={1.75} />
                          <span className="text-[13px] font-semibold leading-snug">
                            New session
                          </span>
                        </button>
                      </div>
                    ) : null}
                  </>
                ) : null}
              </div>
            </li>
          );
        }
        return (
          <SessionListItem
            key={entry.session.id}
            session={entry.session}
            cwd={cwd}
            motion={motion}
          >
            {renderSessionCard(entry.session)}
          </SessionListItem>
        );
      })}
      {hasMore ? (
        <li ref={loadMoreRef} aria-hidden className="h-px list-none" />
      ) : null}
    </ul>
  );
}
