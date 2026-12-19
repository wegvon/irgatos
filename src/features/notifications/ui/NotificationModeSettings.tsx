import { NotificationModePanel } from "./NotificationModePanel";

/** Settings › General, under the Notifications switch. */
export function NotificationModeSettings() {
  return (
    <div className="flex w-[300px] max-w-full flex-col gap-2">
      <NotificationModePanel labels="long" />
      <p className="text-[11px] text-content/45">
        Team Portal staff chats notify you only when your approval or answer is
        needed.
      </p>
    </div>
  );
}
