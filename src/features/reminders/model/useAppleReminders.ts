import { useCallback, useEffect, useRef, useState } from "react";
import {
  appleReminders,
  subscribeAppleReminders,
  type AppleReminder,
  type AppleRemindersSettings,
  type AppleRemindersStatus,
  type InboxTarget,
  type ReminderFilter,
  type ReminderInput,
  type ReminderList,
} from "../../../platform/tauri/appleReminders";

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** The Reminders view's state: connection, lists, the shown reminders. */
export function useAppleReminders() {
  const [status, setStatus] = useState<AppleRemindersStatus | null>(null);
  const [lists, setLists] = useState<ReminderList[]>([]);
  const [items, setItems] = useState<AppleReminder[]>([]);
  const [filter, setFilter] = useState<ReminderFilter>("today");
  const [listId, setListId] = useState<string | undefined>();
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const request = useRef(0);
  const ready = status?.status === "full_access";

  const loadStatus = useCallback(async () => {
    try {
      setStatus(await appleReminders.status());
    } catch (err: unknown) {
      setError(message(err));
    }
  }, []);

  const load = useCallback(async () => {
    if (!ready) return;
    const id = ++request.current;
    setLoading(true);
    try {
      const [nextLists, nextItems] = await Promise.all([
        appleReminders.lists(),
        appleReminders.list(filter, listId, query),
      ]);
      if (id !== request.current) return;
      setLists(nextLists);
      setItems(nextItems);
      setError(null);
    } catch (err: unknown) {
      if (id === request.current) setError(message(err));
    } finally {
      if (id === request.current) setLoading(false);
    }
  }, [ready, filter, listId, query]);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    void load();
  }, [load]);

  // Siri, the iPhone, agents and the sync all change reminders.
  useEffect(
    () =>
      subscribeAppleReminders(() => {
        void loadStatus();
        void loadRef.current();
      }),
    [loadStatus],
  );

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  /** Runs a change and reloads; failures show in place. */
  const run = useCallback(async <T>(work: () => Promise<T>, done?: string) => {
    try {
      const result = await work();
      if (done) setNotice(done);
      await loadRef.current();
      return result;
    } catch (err: unknown) {
      setError(message(err));
      await loadRef.current();
      return undefined;
    }
  }, []);

  const connect = useCallback(async () => {
    try {
      setStatus(await appleReminders.requestAccess());
      setError(null);
    } catch (err: unknown) {
      setError(message(err));
    }
  }, []);

  const toggleComplete = useCallback(
    (reminder: AppleReminder) => {
      const completed = !reminder.completed;
      // It leaves an open view at once; Completed shows it again.
      setItems((current) => current.filter((item) => item.id !== reminder.id));
      return run(
        () => appleReminders.update(reminder.id, { completed }),
        completed ? `Completed “${reminder.title}”.` : undefined,
      );
    },
    [run],
  );

  // Changes made before the last save answers build on each other, not on
  // the settings the panel last rendered; otherwise follow what Rust says.
  const pendingSettings = useRef<AppleRemindersSettings | null>(null);
  const savesInFlight = useRef(0);
  if (status && savesInFlight.current === 0)
    pendingSettings.current = status.settings;
  const saveSettings = useCallback(
    async (patch: Partial<AppleRemindersSettings>) => {
      const base = pendingSettings.current;
      if (!base) return;
      const settings = { ...base, ...patch };
      pendingSettings.current = settings;
      savesInFlight.current += 1;
      try {
        const next = await appleReminders.saveSettings(settings);
        savesInFlight.current -= 1;
        setStatus(next);
        setError(null);
      } catch (err: unknown) {
        savesInFlight.current -= 1;
        setError(message(err));
        await loadStatus();
      }
    },
    [loadStatus],
  );

  const syncNow = useCallback(async () => {
    try {
      const report = await appleReminders.syncNow();
      setNotice(
        report.skipped ??
          (report.errors[0]
            ? `Synced with a problem: ${report.errors[0]}`
            : "Synced."),
      );
      await Promise.all([loadStatus(), loadRef.current()]);
    } catch (err: unknown) {
      setError(message(err));
    }
  }, [loadStatus]);

  return {
    status,
    ready,
    lists,
    items,
    filter,
    setFilter,
    listId,
    setListId,
    query,
    setQuery,
    loading,
    error,
    clearError: () => setError(null),
    notice,
    reload: load,
    connect,
    openSettings: () =>
      void appleReminders
        .openSettings()
        .catch((err: unknown) => setError(message(err))),
    create: (input: ReminderInput) =>
      run(() => appleReminders.create(input), "Added."),
    update: (id: string, input: ReminderInput) =>
      run(() => appleReminders.update(id, input)),
    remove: (id: string) => run(() => appleReminders.remove(id), "Deleted."),
    route: (id: string, target: InboxTarget, irgatId?: string) =>
      run(
        () => appleReminders.route(id, target, irgatId),
        target === "kanban" ? "Sent to the Board." : "Handed over.",
      ),
    createList: (title: string) => run(() => appleReminders.createList(title)),
    toggleComplete,
    saveSettings,
    syncNow,
  };
}

export type AppleRemindersModel = ReturnType<typeof useAppleReminders>;
