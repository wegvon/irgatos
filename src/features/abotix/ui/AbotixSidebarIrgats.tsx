import { useState, useSyncExternalStore } from "react";
import { IrgatContextMenu, type IrgatRailProps } from "../../../app/shell/IrgatRailSection";
import type { PopoverAnchor } from "../../../shared/ui/Popover";
import { ChevronDown, ChevronUp, MoreHorizontal, Plus } from "../../../shared/ui/icons";
import {
  irgatLook,
  irgatsSnapshot,
  listIrgats,
  subscribeIrgats,
} from "../../irgats/model/irgat";
import { IrgatRailMascot } from "../../irgats/ui/IrgatRailMascot";
import { NavBadge, SidebarSection } from "./AbotixSidebarParts";

/** Six Irgats show at first; the rest wait behind "Show all". */
const FIRST = 6;

const STATUS: Record<string, string> = { working: "Working", "needs-you": "Needs you" };

/** The Irgats with their mascot, live state and chats; a click opens one. */
export function AbotixSidebarIrgats({ irgats: rail }: { irgats: IrgatRailProps }) {
  useSyncExternalStore(subscribeIrgats, irgatsSnapshot);
  const irgats = listIrgats();
  const [all, setAll] = useState(false);
  const [expanded, setExpanded] = useState<string>();
  const [menu, setMenu] = useState<{ id: string; anchor: PopoverAnchor }>();
  const shown = all ? irgats : irgats.slice(0, FIRST);
  return (
    <SidebarSection id="irgats" label="Irgats" count={irgats.length} addLabel="New Irgat" onAdd={rail.onCreate}>
      {shown.map((irgat) => {
        const look = irgatLook(irgat);
        const state = rail.states.get(irgat.id) ?? { status: "idle" as const };
        const alert = rail.alerts?.get(irgat.id);
        // The same list the fold shows, so the count and the rows agree.
        const chats = irgat.childSessionIds ?? [];
        const open = expanded === irgat.id;
        const status = irgat.paused ? "Paused" : STATUS[state.status];
        return (
          <div key={irgat.id} data-abx-sb-irgat={irgat.id}>
            <div className="abx-sb-row-wrap">
              <button
                type="button"
                className="abx-sb-row"
                aria-current={rail.activeId === irgat.id ? "true" : undefined}
                title={[look.name, status, state.activity].filter(Boolean).join(" · ")}
                onClick={() => rail.onOpen(irgat.id)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setMenu({ id: irgat.id, anchor: { x: event.clientX, y: event.clientY } });
                }}
              >
                <IrgatRailMascot name={look.mascot} color={look.color} status={state.status} />
                <span className="abx-sb-ell">{look.name}</span>
                {status ? <span className="abx-sb-state" data-state={state.status}>{status}</span> : null}
                <NavBadge count={alert?.needsYou ?? 0} tone="red" />
                <span className="abx-sb-meta" title={`${chats.length} chats`}>{chats.length}</span>
              </button>
              <button
                type="button"
                className="abx-sb-qa"
                aria-label={`${look.name} options`}
                aria-haspopup="menu"
                data-abx-sb-irgat-menu={irgat.id}
                onClick={(event) => setMenu({ id: irgat.id, anchor: event.currentTarget })}
              >
                <MoreHorizontal className="size-3.5" />
              </button>
              {chats.length || rail.onCreateChat ? (
                <button
                  type="button"
                  className="abx-sb-qa"
                  aria-label={open ? `Hide ${look.name}'s chats` : `Show ${look.name}'s chats`}
                  aria-expanded={open}
                  onClick={() => setExpanded(open ? undefined : irgat.id)}
                >
                  <ChevronDown className="size-3.5" />
                </button>
              ) : null}
            </div>
            {open ? (
              <div className="abx-sb-sub" data-abx-sb-irgat-chats={irgat.id}>
                {chats.map((id) => (
                  <button
                    key={id}
                    type="button"
                    className="abx-sb-row abx-sb-row-sub"
                    aria-current={rail.activeSessionId === id ? "true" : undefined}
                    onClick={() => (rail.onOpenChat ? rail.onOpenChat(irgat.id, id) : rail.onOpen(irgat.id))}
                  >
                    <span className="abx-sb-ell">{rail.chatTitles?.get(id) || "Chat"}</span>
                  </button>
                ))}
                {rail.onCreateChat ? (
                  <button type="button" className="abx-sb-row abx-sb-row-sub abx-sb-row-new" onClick={() => rail.onCreateChat?.(irgat.id)}>
                    <Plus className="size-3" />
                    <span>New chat</span>
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })}
      {irgats.length > FIRST ? (
        <button type="button" className="abx-sb-row abx-sb-more" onClick={() => setAll(!all)}>
          {all ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
          <span>{all ? "Show less" : `Show all (${irgats.length - FIRST} more)`}</span>
        </button>
      ) : null}
      {irgats.length ? null : (
        <button type="button" className="abx-sb-row abx-sb-row-new" onClick={rail.onCreate}>
          <Plus className="size-3.5" />
          <span>Create your first Irgat</span>
        </button>
      )}
      {menu ? (
        <IrgatContextMenu
          key={menu.id}
          irgatId={menu.id}
          anchor={menu.anchor}
          onDelete={rail.onDelete}
          onClose={() => setMenu(undefined)}
        />
      ) : null}
    </SidebarSection>
  );
}
