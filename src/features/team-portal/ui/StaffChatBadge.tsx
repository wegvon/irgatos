import { useSyncExternalStore } from "react";
import {
  staffChat,
  staffChatsVersion,
  subscribeStaffChats,
} from "../model/teamPortalSessionStore";

/** "Personel · Ahmet" on a staff member's chat in Boss's Irgat rail. */
export function StaffChatBadge({ sessionId }: { sessionId: string }) {
  useSyncExternalStore(subscribeStaffChats, staffChatsVersion);
  const chat = staffChat(sessionId);
  if (!chat) return null;
  const label = `Personel · ${chat.memberName || "staff"}`;
  return (
    <span
      title={label}
      data-staff-chat={chat.memberId}
      className="max-w-[45%] shrink-0 truncate rounded bg-content/8 px-1 text-[10px] font-normal text-content/55"
    >
      {label}
    </span>
  );
}
