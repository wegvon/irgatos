import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { ListFilter, Plus, Search } from "../../../shared/ui/icons";
import type { SidebarTabId } from "../../../features/settings/model/appearance";
import type { useAnimatedReorder } from "../../../shared/hooks/useAnimatedReorder";
import { MOD } from "../../../platform/tauri/platform";
import { IconButton } from "../TitleBar";
import { TAB_LABELS } from "./CompactProjectRail";
import { DiffStat } from "./SessionCardParts";

/** "Changes +3 -1": the Changes tab's accessible label with its diff stat. */
export function changesTabLabel(additions: number, deletions: number): string {
  if (additions <= 0 && deletions <= 0) return "Changes";
  return [
    "Changes",
    additions > 0 ? `+${additions}` : "",
    deletions > 0 ? `-${deletions}` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** The workspace tabs, reorderable by drag. */
export function WorkspaceTabItems({
  tabs,
  activeTab,
  sortable,
  changesLabel,
  changeAdditions,
  changeDeletions,
  onPick,
}: {
  tabs: SidebarTabId[];
  activeTab: SidebarTabId;
  sortable: ReturnType<typeof useAnimatedReorder<SidebarTabId>>;
  changesLabel: string;
  changeAdditions: number;
  changeDeletions: number;
  onPick: (tab: SidebarTabId) => void;
}) {
  const hasChangeStats = changeAdditions > 0 || changeDeletions > 0;
  return tabs.map((itemId) => {
    const active = activeTab === itemId;
    const isChangesTab = itemId === "changes";
    return (
      <div
        key={itemId}
        ref={(el) => sortable.setItemRef(itemId, el)}
        className="reorder-item workspace-tab relative flex min-w-0 flex-1 touch-none items-stretch"
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          sortable.onItemPointerDown(itemId, event);
        }}
      >
        <button
          type="button"
          role="tab"
          aria-selected={active}
          aria-label={isChangesTab ? changesLabel : undefined}
          data-tauri-drag-region="false"
          onClick={() => {
            if (sortable.consumeClick()) return;
            onPick(itemId);
          }}
          className={`relative flex h-6 min-w-0 flex-1 items-center justify-center self-center rounded-md px-2 text-[12px] leading-none ${
            active ? "bg-selection text-content" : "text-content/50"
          }`}
        >
          {isChangesTab && hasChangeStats ? (
            <DiffStat additions={changeAdditions} deletions={changeDeletions} />
          ) : (
            <span className="block truncate leading-label">
              {TAB_LABELS[itemId]}
            </span>
          )}
        </button>
      </div>
    );
  });
}

/** Conversation search plus the filter menu button above the session list. */
export function SessionsSearchBar({
  query,
  onQueryChange,
  filtersActive,
  filterMenuOpen,
  onFilterButtonClick,
}: {
  query: string;
  onQueryChange: (query: string) => void;
  filtersActive: boolean;
  filterMenuOpen: boolean;
  onFilterButtonClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
}) {
  return (
    <div className="flex h-9 shrink-0 items-center gap-1 border-b border-stroke px-2">
      <div className="relative flex h-7 min-w-0 flex-1 items-center">
        <Search className="pointer-events-none absolute left-2 size-3 shrink-0 opacity-50" />
        <input
          type="text"
          value={query}
          placeholder="Search conversations..."
          aria-label="Search conversations"
          spellCheck={false}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            if (query) {
              onQueryChange("");
            }
          }}
          className="h-full w-full min-w-0 rounded-md bg-transparent py-0 pl-7 pr-2 text-[12px] text-content outline-none placeholder:text-content/35"
        />
      </div>
      <SessionsHeaderButton
        label="Filter sessions"
        active={filtersActive}
        open={filterMenuOpen}
        hasPopup
        onClick={onFilterButtonClick}
      >
        <ListFilter className="size-3" strokeWidth={1.75} />
      </SessionsHeaderButton>
    </div>
  );
}

export function WorkspaceTitleActions({
  onSearch,
  onNew,
}: {
  onSearch?: () => void;
  onNew?: () => void;
}) {
  if (!onSearch && !onNew) return null;
  return (
    <div
      className="flex shrink-0 items-center gap-0.5"
      data-tauri-drag-region="false"
    >
      {onSearch ? (
        <IconButton label={`Go to File (${MOD}P)`} onClick={onSearch}>
          <Search className="size-3.5" strokeWidth={1.75} />
        </IconButton>
      ) : null}
      {onNew ? (
        <IconButton label={`New session (${MOD}T)`} onClick={onNew}>
          <Plus className="size-3.5" strokeWidth={1.75} />
        </IconButton>
      ) : null}
    </div>
  );
}

function SessionsHeaderButton({
  label,
  active = false,
  open = false,
  hasPopup = false,
  onClick,
  children,
}: {
  label: string;
  active?: boolean;
  open?: boolean;
  hasPopup?: boolean;
  onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-expanded={open}
      aria-haspopup={hasPopup ? "menu" : undefined}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={onClick}
      className={`relative z-50 grid size-6 place-items-center rounded-md text-content/50 hover:bg-content/10 hover:text-content ${
        open || active ? "bg-selection text-content" : ""
      }`}
    >
      {children}
    </button>
  );
}
