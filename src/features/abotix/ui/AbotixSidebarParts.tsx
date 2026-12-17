import { useState, type ReactNode } from "react";
import { ChevronDown, Plus } from "../../../shared/ui/icons";

const OPEN_KEY = "irgatos.abotix.sidebar.open.v1";

function readOpen(): Record<string, boolean> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(OPEN_KEY) ?? "{}");
    return value && typeof value === "object" ? (value as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

/** Whether a fold of the sidebar is open, remembered across launches. */
export function useFold(id: string, initial = true): [boolean, () => void] {
  const [open, setOpen] = useState(() => readOpen()[id] ?? initial);
  const toggle = () =>
    setOpen((value) => {
      try {
        localStorage.setItem(OPEN_KEY, JSON.stringify({ ...readOpen(), [id]: !value }));
      } catch {
        // Not remembered; the fold still toggles.
      }
      return !value;
    });
  return [open, toggle];
}

/** A titled, foldable group: Irgats, Projects & Machines, Chats. */
export function SidebarSection({ id, label, count, addLabel, onAdd, children }: {
  id: string;
  label: string;
  count?: number;
  addLabel?: string;
  onAdd?: () => void;
  children: ReactNode;
}) {
  const [open, toggle] = useFold(id);
  return (
    <div className="abx-sb-sec" data-abx-sb-section={id} data-open={open || undefined}>
      <div className="abx-sb-sec-head">
        <button type="button" className="abx-sb-sec-h" aria-expanded={open} onClick={toggle}>
          <ChevronDown className="abx-sb-chev size-3" strokeWidth={2} />
          {label}
          {count != null ? <span className="abx-sb-cnt">{count}</span> : null}
        </button>
        {onAdd ? (
          <button type="button" className="abx-sb-add" aria-label={addLabel} title={addLabel} onClick={onAdd}>
            <Plus className="size-3.5" />
          </button>
        ) : null}
      </div>
      {open ? <div className="abx-sb-sec-body">{children}</div> : null}
    </div>
  );
}

/** A count bubble; `tone` blue for news, red for what waits on the user. */
export function NavBadge({ count, tone }: { count: number; tone?: "blue" | "red" }) {
  if (count <= 0) return null;
  return (
    <span className="abx-sb-nb" data-tone={tone}>
      {count > 99 ? "99+" : count}
    </span>
  );
}
