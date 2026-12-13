import { useEffect, useMemo, useState } from "react";
import { OverlayNav } from "../../../app/shell/TitleBar";
import { WindowControls } from "../../../app/shell/WindowControls";
import { IS_MAC } from "../../../platform/tauri/platform";
import { useLockOverscroll } from "../../../shared/hooks/useLockOverscroll";
import {
  Bell,
  LoaderCircle,
  RefreshCw,
  Search,
  SlidersHorizontal,
  X,
} from "../../../shared/ui/icons";
import { listIrgats } from "../../irgats/model/irgat";
import { mainIrgatId } from "../../irgats/model/mainIrgat";
import { REMINDER_TABS, emptyMessage, setupState } from "../model/reminders";
import {
  useAppleReminders,
  type AppleRemindersModel,
} from "../model/useAppleReminders";
import { ReminderRow, type IrgatChoice } from "./ReminderRow";
import { RemindersQuickAdd } from "./RemindersQuickAdd";
import { RemindersSettingsPanel } from "./RemindersSettingsPanel";

type Props = {
  besideRail?: boolean;
  compactRail?: boolean;
  docked?: boolean;
  onClose: () => void;
  onToggleSidebar?: () => void;
  /** Jumps to the chat a mirrored reminder came from. */
  onOpenSession?: (sessionId: string) => void;
};

/** Asistan first, then the other Irgats, by name. */
function irgatChoices(): IrgatChoice[] {
  const mainId = mainIrgatId();
  const all = listIrgats().map((irgat) => ({
    id: irgat.id,
    name: irgat.name?.trim() || (irgat.id === mainId ? "Asistan" : "Irgat"),
  }));
  const main = all.filter((irgat) => irgat.id === mainId);
  return [...main, ...all.filter((irgat) => irgat.id !== mainId)];
}

function HeaderButton({
  label,
  active = false,
  disabled = false,
  onClick,
  children,
}: {
  label: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active || undefined}
      disabled={disabled}
      onClick={onClick}
      className={`flex size-6 items-center justify-center rounded-md hover:bg-content/5 disabled:opacity-50 ${
        active ? "text-content" : "text-content/60 hover:text-content"
      }`}
    >
      {children}
    </button>
  );
}

/** Apple Reminders, calm and in one place: today first, the rest a tab away. */
export function RemindersView({
  besideRail = false,
  compactRail = false,
  docked = false,
  onClose,
  onToggleSidebar,
  onOpenSession,
}: Props) {
  const model = useAppleReminders();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const lock = useLockOverscroll<HTMLDivElement>();
  const setup = setupState(model.status?.status);
  const todayCount =
    model.filter === "today" && !model.listId ? model.items.length : null;

  const header = (
    <div
      className="flex h-10 shrink-0 select-none items-center border-b border-stroke"
      data-tauri-drag-region="deep"
    >
      {IS_MAC && compactRail ? <div className="w-4 shrink-0" /> : null}
      {IS_MAC && !besideRail ? <div className="w-[78px] shrink-0" /> : null}
      {besideRail ? null : (
        <OverlayNav onBack={onClose} onToggleSidebar={onToggleSidebar} />
      )}
      <div className="flex min-w-0 flex-1 items-center gap-2 px-3 text-[13px]">
        <Bell
          className="size-3.5 shrink-0 text-content/45"
          strokeWidth={1.75}
        />
        <span className="min-w-0 truncate text-content">Reminders</span>
        {todayCount ? (
          <span className="text-[12px] text-content/45">
            {todayCount} today
          </span>
        ) : null}
      </div>
      {setup === "ready" ? (
        <div className="flex items-center gap-1 px-2">
          <HeaderButton
            label="Refresh"
            disabled={model.loading}
            onClick={() => void model.syncNow()}
          >
            <RefreshCw
              className={`size-3.5 ${model.loading ? "animate-spin" : ""}`}
              strokeWidth={1.75}
            />
          </HeaderButton>
          <HeaderButton
            label="Sync and capture settings"
            active={settingsOpen}
            onClick={() => setSettingsOpen((open) => !open)}
          >
            <SlidersHorizontal className="size-3.5" strokeWidth={1.75} />
          </HeaderButton>
        </div>
      ) : null}
      {IS_MAC || docked ? null : <WindowControls />}
    </div>
  );

  return (
    <div
      role="region"
      aria-label="Reminders"
      data-app-reminders
      className="flex min-h-0 min-w-0 flex-1 flex-col text-content"
    >
      {header}
      {model.status === null ? (
        <div className="flex flex-1 items-center justify-center text-[12px] text-content/50">
          {model.error ?? <LoaderCircle className="size-4 animate-spin" />}
        </div>
      ) : setup !== "ready" ? (
        <SetupCard model={model} setup={setup} />
      ) : (
        <div
          ref={lock}
          className="min-h-0 flex-1 overflow-y-auto overscroll-none"
        >
          <div className="mx-auto flex max-w-[760px] flex-col gap-3 px-4 py-3">
            {settingsOpen ? (
              <RemindersSettingsPanel
                status={model.status}
                lists={model.lists}
                onSave={(settings) => void model.saveSettings(settings)}
                onSyncNow={model.syncNow}
              />
            ) : null}
            {model.status.settings.enabled ? null : (
              <div className="flex items-center gap-2 rounded-lg border border-stroke px-3 py-2 text-[12.5px] text-content/65">
                <span className="min-w-0 flex-1">
                  Siri capture and chat-reminder sync are paused.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (model.status)
                      void model.saveSettings({
                        ...model.status.settings,
                        enabled: true,
                      });
                  }}
                  className="rounded-md bg-accent px-2.5 py-1 text-[12px] font-medium text-background-base"
                >
                  Turn on
                </button>
              </div>
            )}
            <ReminderBody model={model} onOpenSession={onOpenSession} />
          </div>
        </div>
      )}
    </div>
  );
}

function ReminderBody({
  model,
  onOpenSession,
}: {
  model: AppleRemindersModel;
  onOpenSession?: (sessionId: string) => void;
}) {
  const [search, setSearch] = useState(model.query);
  const irgats = useMemo(irgatChoices, []);
  const list = model.lists.find((entry) => entry.id === model.listId);
  const { setQuery } = model;
  // Typing settles before the list is read again.
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search, setQuery]);

  const tabs = list
    ? [{ id: "all" as const, label: "All" }, ...REMINDER_TABS]
    : REMINDER_TABS;
  return (
    <>
      <div
        className="flex flex-wrap items-center gap-1"
        role="tablist"
        aria-label="Show"
      >
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={model.filter === tab.id}
            onClick={() => model.setFilter(tab.id)}
            className={`rounded-full px-2.5 py-1 text-[12px] ${
              model.filter === tab.id
                ? "bg-accent/15 text-content"
                : "text-content/55 hover:bg-content/5 hover:text-content"
            }`}
          >
            {tab.label}
          </button>
        ))}
        <label className="ml-auto flex items-center gap-1 rounded-md border border-content/10 px-1.5 py-0.5">
          <Search className="size-3 text-content/40" strokeWidth={1.75} />
          <input
            aria-label="Search reminders"
            placeholder="Search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="w-28 bg-transparent text-[12px] text-content outline-none placeholder:text-content/35"
          />
        </label>
      </div>
      {model.lists.length ? (
        <div className="flex flex-wrap gap-1" aria-label="Lists">
          {model.lists.map((entry) => {
            const active = entry.id === model.listId;
            return (
              <button
                key={entry.id}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  model.setListId(active ? undefined : entry.id);
                  if (!active && model.filter !== "completed")
                    model.setFilter("all");
                  if (active && model.filter === "all")
                    model.setFilter("today");
                }}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11.5px] ${
                  active
                    ? "border-accent/50 bg-accent/10 text-content"
                    : "border-content/10 text-content/60 hover:text-content"
                }`}
              >
                <span
                  aria-hidden
                  className="size-2 rounded-full"
                  style={{ background: entry.color || "currentColor" }}
                />
                {entry.title}
                <span className="text-content/40">{entry.count}</span>
              </button>
            );
          })}
        </div>
      ) : null}
      <RemindersQuickAdd
        lists={model.lists}
        listId={model.listId}
        onAdd={model.create}
      />
      {model.error ? (
        <div className="flex items-start gap-2 rounded-md bg-red-500/10 px-2.5 py-1.5 text-[12px] text-red-400">
          <span className="min-w-0 flex-1">{model.error}</span>
          <button type="button" aria-label="Dismiss" onClick={model.clearError}>
            <X className="size-3" strokeWidth={2} />
          </button>
        </div>
      ) : null}
      {model.notice ? (
        <div role="status" className="text-[12px] text-content/55">
          {model.notice}
        </div>
      ) : null}
      {model.items.length === 0 ? (
        <p className="py-8 text-center text-[12.5px] text-content/45">
          {model.loading ? "Loading…" : emptyMessage(model.filter, list?.title)}
        </p>
      ) : (
        <ul className="flex flex-col" aria-label="Reminders">
          {model.items.map((reminder) => (
            <ReminderRow
              key={reminder.id}
              reminder={reminder}
              lists={model.lists}
              irgats={irgats}
              onToggle={() => void model.toggleComplete(reminder)}
              onSave={(input) => model.update(reminder.id, input)}
              onDelete={() => void model.remove(reminder.id)}
              onRoute={(target, irgatId) =>
                void model.route(reminder.id, target, irgatId)
              }
              onOpenChat={onOpenSession}
            />
          ))}
        </ul>
      )}
    </>
  );
}

const SETUP_COPY = {
  connect: {
    title: "Connect Apple Reminders",
    body: "Your reminders from this Mac, iPhone and Apple Watch, here in one calm list.",
  },
  denied: {
    title: "Irgatos cannot see your reminders",
    body: "Turn on Irgatos under System Settings › Privacy & Security › Reminders, then come back.",
  },
  rebuild: {
    title: "This build cannot ask for Reminders",
    body: "It is missing the Reminders permission text. Install a freshly built Irgatos app, then connect.",
  },
  restricted: {
    title: "Reminders is restricted on this Mac",
    body: "Screen Time or a device profile blocks access to Reminders.",
  },
  unsupported: {
    title: "Apple Reminders needs a Mac",
    body: "Reminders sync works in Irgatos on macOS.",
  },
} as const;

function SetupCard({
  model,
  setup,
}: {
  model: AppleRemindersModel;
  setup: Exclude<ReturnType<typeof setupState>, "ready">;
}) {
  const copy = SETUP_COPY[setup];
  const [busy, setBusy] = useState(false);
  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <div className="flex max-w-[380px] flex-col gap-3 rounded-xl border border-stroke p-5 text-[13px]">
        <Bell className="size-5 text-accent" strokeWidth={1.75} />
        <h2 className="text-[15px] font-medium text-content">{copy.title}</h2>
        <p className="text-content/60">{copy.body}</p>
        {setup === "connect" ? (
          <ul className="flex list-disc flex-col gap-1 pl-4 text-[12.5px] text-content/55">
            <li>Tick off, add and edit reminders without leaving Irgatos.</li>
            <li>
              Tell Siri “add … to my Irgatos list”: it lands on your Board.
            </li>
            <li>
              Chat reminders and items waiting for you show up on your iPhone.
            </li>
          </ul>
        ) : null}
        {model.error ? (
          <p className="text-[12px] text-red-400">{model.error}</p>
        ) : null}
        {setup === "connect" ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void model.connect().finally(() => setBusy(false));
            }}
            className="self-start rounded-md bg-accent px-3 py-1.5 text-[12.5px] font-medium text-background-base disabled:opacity-50"
          >
            {busy ? "Waiting for macOS…" : "Connect Apple Reminders"}
          </button>
        ) : null}
        {setup === "denied" ? (
          <div className="flex gap-2">
            <button
              type="button"
              onClick={model.openSettings}
              className="rounded-md bg-accent px-3 py-1.5 text-[12.5px] font-medium text-background-base"
            >
              Open System Settings
            </button>
            <button
              type="button"
              onClick={() => void model.connect()}
              className="rounded-md border border-content/10 px-3 py-1.5 text-[12.5px] text-content/70 hover:bg-content/10"
            >
              Check again
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
