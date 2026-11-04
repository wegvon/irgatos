import { useRef, useState } from "react";
import { Clock } from "../../../shared/ui/icons";
import { ExplorerMenu } from "../../files/ui/ExplorerMenu";
import type { FleetEntry } from "../model/fleet";
import { snoozeChoices, snoozeEntry } from "../model/fleetSnooze";

/** "Snooze" on a session that waits on the user: hides it until a time. */
export function FleetSnoozeButton({ entry }: { entry: FleetEntry }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const choices = open ? snoozeChoices(entry) : [];
  return (
    <>
      <button
        ref={trigger}
        type="button"
        data-fleet-snooze={entry.sessionId}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Put this away for now. The agent keeps waiting; it comes back at the time you pick or when it asks something new."
        onClick={() => setOpen((value) => !value)}
        className="inline-flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-[11px] text-content/55 hover:bg-content/10 hover:text-content"
      >
        <Clock className="size-3" strokeWidth={1.75} />
        Snooze
      </button>
      {open && trigger.current ? (
        <ExplorerMenu
          anchor={trigger.current}
          width={232}
          ariaLabel="Snooze"
          header={
            <p className="px-2 py-1.5 text-[11px] text-content/45">
              Not answered; the agent keeps waiting
            </p>
          }
          items={choices.map((choice) => ({ kind: "item", id: choice.id, label: choice.label }))}
          onPick={(id) => {
            const choice = choices.find((item) => item.id === id);
            setOpen(false);
            if (choice) snoozeEntry(entry, choice.remindAt);
          }}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}
