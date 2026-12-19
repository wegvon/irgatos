import { useRef, useState } from "react";
import { Popover } from "../../../shared/ui/Popover";
import { Bell, BellOff } from "../../../shared/ui/icons";
import {
  MODE_COPY,
  NotificationModePanel,
  useNotificationMode,
} from "./NotificationModePanel";

/** The title bar's bell: notification mode and one-click Focus. */
export function NotificationFocusChip({
  onOpenFleet,
}: {
  onOpenFleet?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const { state, focusActive, summary, remaining } = useNotificationMode();
  const label = focusActive
    ? `Focus${remaining ? ` · ${remaining}` : ""}`
    : "Notifications";
  const title = focusActive
    ? `Focus on${summary ? ` · held: ${summary}` : ""}`
    : `Notifications: ${MODE_COPY[state.mode].long}${
        summary ? ` · while focusing: ${summary}` : ""
      }`;

  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={title}
        data-tauri-drag-region="false"
        onClick={() => setOpen((value) => !value)}
        className={`relative flex h-6 items-center gap-1.5 rounded-md px-1.5 text-[12px] ${
          focusActive
            ? "bg-accent/15 text-accent hover:bg-accent/25"
            : "text-content/50 hover:bg-content/10 hover:text-content"
        }`}
      >
        {focusActive ? (
          <BellOff className="size-3.5" strokeWidth={1.75} />
        ) : (
          <Bell className="size-3.5" strokeWidth={1.75} />
        )}
        {focusActive ? <span>{label}</span> : null}
        {summary ? (
          <span
            aria-hidden="true"
            className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-accent"
          />
        ) : null}
      </button>
      {open ? (
        <Popover
          anchor={trigger}
          align="end"
          width={280}
          role="dialog"
          aria-label="Notification mode and focus"
          onDismiss={() => setOpen(false)}
          className="p-3"
        >
          <NotificationModePanel
            onOpenFleet={onOpenFleet}
            onOpenChat={() => setOpen(false)}
          />
        </Popover>
      ) : null}
    </>
  );
}
