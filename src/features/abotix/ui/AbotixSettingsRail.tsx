import { useMemo, useState, type KeyboardEvent } from "react";
import { SECTION_ICONS } from "../../../app/shell/SettingsRail";
import { IS_MAC } from "../../../platform/tauri/platform";
import { useLockOverscroll } from "../../../shared/hooks/useLockOverscroll";
import { ArrowLeft, Search, X } from "../../../shared/ui/icons";
import {
  searchSettings,
  settingsSectionsByGroup,
  type SettingsSectionId,
} from "../../settings/model/settings";
import { AbotixThemeSwitch } from "./AbotixSidebar";

type Props = {
  section?: SettingsSectionId;
  onSelect: (section: SettingsSectionId) => void;
  onClose: () => void;
  /** The compact title bar above already holds the window's drag strip. */
  titleBarAbove?: boolean;
};

/**
 * The Abotix sidebar while Settings are open: Back, a filter, then the same
 * grouped pages the classic Settings rail lists.
 */
export function AbotixSettingsRail({ section = "general", onSelect, onClose, titleBarAbove }: Props) {
  const lockOverscroll = useLockOverscroll<HTMLDivElement>();
  const [query, setQuery] = useState("");
  const groups = useMemo(() => {
    if (!query.trim()) return settingsSectionsByGroup();
    // A page stays when its name or any setting on it matches.
    const hits = new Set(searchSettings(query, 500).map((result) => result.section));
    return settingsSectionsByGroup()
      .map((group) => ({ ...group, sections: group.sections.filter((item) => hits.has(item.id)) }))
      .filter((group) => group.sections.length > 0);
  }, [query]);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      const first = groups[0]?.sections[0];
      if (first) onSelect(first.id);
    } else if (event.key === "Escape" && query) {
      // Clear the filter first; a second Escape closes Settings.
      event.preventDefault();
      setQuery("");
    }
  };

  return (
    <aside className="abx-sb" aria-label="Settings" data-abotix-settings-rail>
      {titleBarAbove ? null : (
        <div className="abx-sb-titlebar" data-tauri-drag-region="deep">
          {IS_MAC ? <div className="w-[70px] shrink-0" /> : null}
        </div>
      )}
      <div className="abx-sb-top">
        <button type="button" className="abx-sb-row abx-sbs-back" data-abx-settings-back onClick={onClose}>
          <ArrowLeft className="size-4" />
          <span className="abx-sb-ell">Back</span>
        </button>
        <label className="abx-sb-search abx-sbs-filter">
          <Search className="size-4" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder="Find a setting"
            aria-label="Filter settings pages"
            spellCheck={false}
            autoComplete="off"
          />
          {query ? (
            <button type="button" aria-label="Clear filter" onClick={() => setQuery("")}>
              <X className="size-3.5" />
            </button>
          ) : null}
        </label>
      </div>

      <div ref={lockOverscroll} className="abx-sb-scroll" aria-label="Settings pages">
        {groups.map((group) => (
          <div key={group.id} className="abx-sbs-group">
            <div className="abx-sb-lbl">{group.label}</div>
            {group.sections.map((item) => {
              const Icon = SECTION_ICONS[item.id];
              return (
                <button
                  key={item.id}
                  type="button"
                  className="abx-sb-row"
                  data-abx-settings-section={item.id}
                  aria-current={item.id === section ? "page" : undefined}
                  onClick={() => onSelect(item.id)}
                >
                  <Icon className="size-4" strokeWidth={1.75} />
                  <span className="abx-sb-ell">{item.label}</span>
                </button>
              );
            })}
          </div>
        ))}
        {groups.length ? null : <p className="abx-sb-empty">No matching settings</p>}
      </div>

      <div className="abx-sb-foot abx-sbs-foot">
        <AbotixThemeSwitch />
      </div>
    </aside>
  );
}
