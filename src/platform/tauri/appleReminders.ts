import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/** Apple Reminders through EventKit; see `src-tauri/src/apple_reminders`. */

export type AppleRemindersAuth =
  | "not_determined"
  | "denied"
  | "restricted"
  | "full_access"
  | "write_only"
  | "missing_usage_description"
  | "unsupported";

export type ReminderPriority = "none" | "low" | "medium" | "high";

export type InboxTarget = "kanban" | "asistan" | "both";

export type AppleRemindersSettings = {
  enabled: boolean;
  inboxListName: string;
  inboxEnabled: boolean;
  inboxTarget: InboxTarget;
  mirrorSessionReminders: boolean;
  mirrorAttentionItems: boolean;
  mirrorListName: string;
};

export type AppleRemindersStatus = {
  status: AppleRemindersAuth;
  message: string;
  settings: AppleRemindersSettings;
  lastSyncAt: number | null;
  lastSyncError: string | null;
};

export type ReminderList = {
  id: string;
  title: string;
  color: string;
  count: number;
  isDefault: boolean;
};

/** Where a reminder came from in Irgatos. */
export type ReminderLink = {
  kind: "session" | "attention" | "inbox";
  sessionId: string | null;
  cardId: string | null;
  irgatId: string | null;
  taskId: string | null;
};

export type AppleReminder = {
  id: string;
  externalId: string | null;
  title: string;
  notes: string | null;
  listId: string;
  listName: string;
  listColor: string;
  dueAt: number | null;
  allDay: boolean;
  priority: ReminderPriority;
  completed: boolean;
  completedAt: number | null;
  url: string | null;
  createdAt: number | null;
  updatedAt: number | null;
  link?: ReminderLink | null;
};

export type ReminderFilter =
  "today" | "overdue" | "upcoming" | "all" | "completed" | "irgatos";

/** A new reminder or the fields to change; omitted ones stay. */
export type ReminderInput = {
  title?: string;
  listId?: string;
  notes?: string;
  dueAt?: number;
  clearDue?: boolean;
  allDay?: boolean;
  priority?: ReminderPriority;
  url?: string;
  completed?: boolean;
};

export type SyncReport = {
  skipped: string | null;
  captured: number;
  sessionsMirrored: number;
  sessionsUpdated: number;
  sessionsCleared: number;
  attentionMirrored: number;
  attentionResolved: number;
  completedInReminders: number;
  completedInIrgatos: number;
  errors: string[];
};

export const APPLE_REMINDERS_CHANGED = "apple-reminders:changed";

export const appleReminders = {
  status: () => invoke<AppleRemindersStatus>("apple_reminders_status"),
  requestAccess: () =>
    invoke<AppleRemindersStatus>("apple_reminders_request_access"),
  openSettings: () => invoke<void>("apple_reminders_open_settings"),
  lists: () => invoke<ReminderList[]>("apple_reminders_lists"),
  createList: (title: string) =>
    invoke<ReminderList>("apple_reminders_create_list", { title }),
  list: (filter: ReminderFilter, listId?: string, query?: string) =>
    invoke<AppleReminder[]>("apple_reminders_list", {
      filter,
      listId: listId ?? null,
      query: query?.trim() || null,
      limit: null,
    }),
  create: (input: ReminderInput) =>
    invoke<AppleReminder>("apple_reminders_create", { input }),
  update: (id: string, input: ReminderInput) =>
    invoke<AppleReminder>("apple_reminders_update", { id, input }),
  remove: (id: string) => invoke<void>("apple_reminders_delete", { id }),
  saveSettings: (settings: AppleRemindersSettings) =>
    invoke<AppleRemindersStatus>("apple_reminders_save_settings", { settings }),
  syncNow: () => invoke<SyncReport>("apple_reminders_sync_now"),
  route: (id: string, target: InboxTarget, irgatId?: string) =>
    invoke<ReminderLink>("apple_reminders_route", {
      id,
      target,
      irgatId: irgatId ?? null,
    }),
};

/** Calls `onChange` whenever reminders, links or the sync status change. */
export function subscribeAppleReminders(onChange: () => void): () => void {
  const stop = listen(APPLE_REMINDERS_CHANGED, onChange);
  return () => void stop.then((unlisten) => unlisten());
}
