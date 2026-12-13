import { useId, useState } from "react";
import type {
  AppleRemindersSettings,
  AppleRemindersStatus,
  InboxTarget,
  ReminderList,
} from "../../../platform/tauri/appleReminders";
import { RefreshCw } from "../../../shared/ui/icons";
import { SwitchRow } from "../../irgats/ui/irgatPanelParts";
import { syncLabel } from "../model/reminders";

type Props = {
  status: AppleRemindersStatus;
  lists: readonly ReminderList[];
  /** Saves only what changed, merged into the latest settings. */
  onSave: (patch: Partial<AppleRemindersSettings>) => void;
  onSyncNow: () => Promise<void>;
};

const TARGETS: readonly { id: InboxTarget; label: string; hint: string }[] = [
  {
    id: "kanban",
    label: "Board",
    hint: "A card on the Board, where you follow all work.",
  },
  {
    id: "asistan",
    label: "Asistan",
    hint: "A task Asistan picks up on its next turn.",
  },
  { id: "both", label: "Both", hint: "A Board card that Asistan works on." },
];

/** A list name: one of the user's lists, or a new one made on the next sync. */
function ListName({
  label,
  value,
  lists,
  onCommit,
}: {
  label: string;
  value: string;
  lists: readonly ReminderList[];
  onCommit: (name: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const listId = useId();
  const commit = () => {
    const name = draft.trim();
    if (!name) setDraft(value);
    else if (name !== value) onCommit(name);
  };
  return (
    <label className="flex items-center gap-3 px-3 py-2 text-[13px] text-content/90">
      <span className="min-w-0 flex-1">{label}</span>
      <input
        aria-label={label}
        list={listId}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit();
        }}
        className="w-36 rounded-md border border-content/10 bg-transparent px-2 py-1 text-[12px] text-content outline-none focus:border-accent/60"
      />
      <datalist id={listId}>
        {lists.map((list) => (
          <option key={list.id} value={list.title} />
        ))}
      </datalist>
    </label>
  );
}

/** Siri capture, mirroring and sync, in one compact panel. */
export function RemindersSettingsPanel({
  status,
  lists,
  onSave,
  onSyncNow,
}: Props) {
  const settings = status.settings;
  const [syncing, setSyncing] = useState(false);
  const change = (patch: Partial<AppleRemindersSettings>) => onSave(patch);

  return (
    <section
      aria-label="Reminders sync settings"
      className="flex flex-col divide-y divide-stroke rounded-lg border border-stroke text-content"
    >
      <div className="px-3 pb-1 pt-2.5 text-[11px] font-medium uppercase tracking-wide text-content/45">
        Siri and iPhone capture
      </div>
      <SwitchRow
        label="File new reminders into Irgatos"
        description={`Say “Remind me to … in my ${settings.inboxListName} list” to Siri, or add one on your iPhone.`}
        on={settings.inboxEnabled}
        onChange={(on) => change({ inboxEnabled: on })}
      />
      <ListName
        key={`inbox-${settings.inboxListName}`}
        label="Capture list"
        value={settings.inboxListName}
        lists={lists}
        onCommit={(name) => change({ inboxListName: name })}
      />
      <div className="flex flex-col gap-1.5 px-3 py-2">
        <span className="text-[13px] text-content/90">Send them to</span>
        <div
          role="radiogroup"
          aria-label="Send captured reminders to"
          className="flex gap-1"
        >
          {TARGETS.map((target) => (
            <button
              key={target.id}
              type="button"
              role="radio"
              aria-checked={settings.inboxTarget === target.id}
              title={target.hint}
              disabled={!settings.inboxEnabled}
              onClick={() => change({ inboxTarget: target.id })}
              className={`flex-1 rounded-md border px-2 py-1 text-[12px] disabled:opacity-40 ${
                settings.inboxTarget === target.id
                  ? "border-accent/60 bg-accent/15 text-content"
                  : "border-content/10 text-content/60 hover:text-content"
              }`}
            >
              {target.label}
            </button>
          ))}
        </div>
        <span className="text-[11.5px] text-content/40">
          {TARGETS.find((target) => target.id === settings.inboxTarget)?.hint}
        </span>
      </div>

      <div className="px-3 pb-1 pt-2.5 text-[11px] font-medium uppercase tracking-wide text-content/45">
        Into Apple Reminders
      </div>
      <SwitchRow
        label="Chat reminders"
        description="Each “Remind me” on a chat shows up in Reminders; tick it off on your iPhone to clear it."
        on={settings.mirrorSessionReminders}
        onChange={(on) => change({ mirrorSessionReminders: on })}
      />
      <SwitchRow
        label="Items waiting for you"
        description="When an Irgat needs your decision, it shows up in Reminders and ticks itself off once settled."
        on={settings.mirrorAttentionItems}
        onChange={(on) => change({ mirrorAttentionItems: on })}
      />
      <ListName
        key={`mirror-${settings.mirrorListName}`}
        label="Show them in list"
        value={settings.mirrorListName}
        lists={lists}
        onCommit={(name) => change({ mirrorListName: name })}
      />

      <SwitchRow
        label="Sync with Apple Reminders"
        description="Turn off to pause capture and mirroring. Your reminders stay as they are."
        on={settings.enabled}
        onChange={(on) => change({ enabled: on })}
      />
      <div className="flex items-center gap-2 px-3 py-2 text-[12px] text-content/50">
        <span
          className="min-w-0 flex-1 truncate"
          title={status.lastSyncError ?? undefined}
        >
          {status.lastSyncError
            ? `Last sync had a problem: ${status.lastSyncError}`
            : syncLabel(status.lastSyncAt)}
        </span>
        <button
          type="button"
          disabled={syncing || !settings.enabled}
          onClick={() => {
            setSyncing(true);
            void onSyncNow().finally(() => setSyncing(false));
          }}
          className="flex items-center gap-1.5 rounded-md border border-content/10 px-2.5 py-1 text-content/70 hover:bg-content/10 hover:text-content disabled:opacity-40"
        >
          <RefreshCw
            className={`size-3 ${syncing ? "animate-spin" : ""}`}
            strokeWidth={1.75}
          />
          Sync now
        </button>
      </div>
    </section>
  );
}
