import { useEffect, useMemo, useReducer } from "react";
import type { RailAlertCounts } from "../../../app/shell/RailAlert";
import { pathKey, projectName } from "../../../shared/lib/paths";
import { useProjectMenu } from "../../../app/shell/useProjectMenu";
import { ChevronDown, Folder, Globe, Monitor, MoreHorizontal, Plus } from "../../../shared/ui/icons";
import { useRemoteMachines, useRemoteMachinesOnline } from "../../connections/model/connections";
import {
  sameProjectPath,
  subscribeProjectPathsChanged,
  type RecentProject,
} from "../../projects/model/recents";
import type { SidebarTabId } from "../../settings/model/appearance";
import { useDeveloperMode } from "../../settings/model/displayPrefs";
import { machineGroups, type MachineGroup } from "../model/machines";
import { NavBadge, SidebarSection, useFold } from "./AbotixSidebarParts";

export type AbotixProjectsProps = {
  cwd: string;
  recents?: RecentProject[];
  busyProjectPaths?: Iterable<string>;
  projectAlerts?: ReadonlyMap<string, RailAlertCounts>;
  onSelectProject: (path: string) => void;
  onOpenProject?: () => void;
  onRemoveProject?: (path: string, options: { purgeData: boolean }) => void;
  onOpenNotificationSettings?: (projectPath?: string) => void;
  /** Starts a new session in the open project. */
  onNew?: () => string | void;
  /** The open project's Sessions / Explorer / Changes panel. */
  panel: { open: boolean; tab: SidebarTabId; onShow: (tab: SidebarTabId) => void };
};

const PANEL_TABS: { tab: SidebarTabId; label: string; developer?: true }[] = [
  { tab: "sessions", label: "Sessions" },
  { tab: "files", label: "Explorer" },
  { tab: "changes", label: "Changes", developer: true },
];

/** This Mac and every connected machine, each with its projects. */
export function AbotixSidebarProjects(props: AbotixProjectsProps) {
  const { machines } = useRemoteMachines(true);
  const online = useRemoteMachinesOnline(machines.map((machine) => machine.id));
  const recents = props.recents;
  // Pins and rail order live in storage, not props: re-group when they change.
  const [pathsVersion, bumpPaths] = useReducer((n: number) => n + 1, 0);
  useEffect(() => subscribeProjectPathsChanged(bumpPaths), []);
  const groups = useMemo(
    () => machineGroups(recents ?? [], props.cwd, machines),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [recents, props.cwd, machines, pathsVersion],
  );
  const busy = useMemo(() => [...(props.busyProjectPaths ?? [])], [props.busyProjectPaths]);
  const total = groups.reduce((sum, group) => sum + group.projects.length, 0);
  // The rail's own project menu: pin, look, groups, editors, archive, delete.
  const menu = useProjectMenu({
    onRemoveProject: props.onRemoveProject,
    onOpenNotificationSettings: props.onOpenNotificationSettings,
  });
  return (
    <SidebarSection id="projects" label="Projects & Machines" count={total} addLabel="Add project" onAdd={props.onOpenProject}>
      {groups.map((group) => (
        <MachineGroupRows
          key={group.id}
          group={group}
          online={group.machine ? online[group.machine.id] : true}
          busy={busy}
          onOpenMenu={menu.open}
          {...props}
        />
      ))}
      {menu.element}
    </SidebarSection>
  );
}

function MachineGroupRows({ group, online, busy, onOpenMenu, ...props }: AbotixProjectsProps & {
  onOpenMenu: (path: string, x: number, y: number) => void;
  group: MachineGroup;
  online: boolean | undefined;
  busy: readonly string[];
}) {
  const [open, toggle] = useFold(`machine:${group.id}`);
  const developerMode = useDeveloperMode();
  const Icon = group.machine ? Globe : Monitor;
  return (
    <div data-abx-sb-machine={group.id}>
      <button type="button" className="abx-sb-grp" aria-expanded={open} onClick={toggle}>
        <Icon className="size-3.5" />
        <span className="abx-sb-ell">{group.name}</span>
        <span
          className="abx-sb-online"
          data-state={online == null ? "checking" : online ? "on" : "off"}
          title={online == null ? "Checking" : online ? "Online" : "Offline"}
        />
        <small>{group.projects.length}</small>
        <ChevronDown className="abx-sb-chev ml-auto size-3" strokeWidth={2} />
      </button>
      {open ? (
        <div className="abx-sb-proj">
          {group.projects.map(({ path }) => {
            const active = sameProjectPath(path, props.cwd);
            const alert = props.projectAlerts?.get(pathKey(path));
            const running = busy.some((entry) => sameProjectPath(entry, path));
            return (
              <div key={path}>
                <div className="abx-sb-row-wrap">
                <button
                  type="button"
                  className="abx-sb-row"
                  data-abx-sb-project={path}
                  aria-current={active ? "true" : undefined}
                  title={path}
                  onClick={() => props.onSelectProject(path)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    onOpenMenu(path, event.clientX, event.clientY);
                  }}
                >
                  <Folder className="size-3.5" />
                  <span className="abx-sb-ell">{projectName(path)}</span>
                  <NavBadge count={alert?.needsYou ?? 0} tone="red" />
                  {running ? <span className="abx-sb-pdot" title="Working" /> : null}
                </button>
                <button
                  type="button"
                  className="abx-sb-qa"
                  aria-label={`${projectName(path)} options`}
                  aria-haspopup="menu"
                  data-abx-sb-project-menu={path}
                  onClick={(event) => {
                    const box = event.currentTarget.getBoundingClientRect();
                    onOpenMenu(path, box.left, box.bottom);
                  }}
                >
                  <MoreHorizontal className="size-3.5" />
                </button>
                </div>
                {active ? (
                  <div className="abx-sb-sub">
                    {PANEL_TABS.filter((entry) => developerMode || !entry.developer).map(({ tab, label }) => (
                      <button
                        key={tab}
                        type="button"
                        className="abx-sb-row abx-sb-row-sub"
                        data-abx-sb-panel={tab}
                        aria-current={props.panel.open && props.panel.tab === tab ? "true" : undefined}
                        onClick={() => props.panel.onShow(tab)}
                      >
                        <span>{label}</span>
                      </button>
                    ))}
                    {props.onNew ? (
                      <button type="button" className="abx-sb-row abx-sb-row-sub abx-sb-row-new" onClick={() => void props.onNew?.()}>
                        <Plus className="size-3" />
                        <span>New session here</span>
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
          {group.projects.length ? null : <p className="abx-sb-empty">No projects yet</p>}
        </div>
      ) : null}
    </div>
  );
}
