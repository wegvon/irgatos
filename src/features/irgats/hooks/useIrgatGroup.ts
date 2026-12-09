import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { irgatLook, irgatsView, subscribeIrgats } from "../model/irgat";
import { loadIrgatFiles, subscribeIrgatFiles } from "../model/irgatFiles";
import { cacheSoulRole } from "../model/irgatGroupContext";
import type { GroupRunState, IrgatGroupRunner } from "../model/irgatGroupRunner";
import {
  groupMembers,
  irgatGroupMessagesView,
  irgatGroupName,
  irgatGroupsView,
  subscribeIrgatGroups,
  type IrgatGroup,
  type IrgatGroupMessage,
} from "../model/irgatGroups";

/** A room member as the room shows it. */
export type GroupMemberView = {
  id: string;
  name: string;
  mascot: string;
  color: string;
  role?: string;
};

/** The room, its name and its current members, kept up to date. */
export function useIrgatGroup(groupId: string): {
  group?: IrgatGroup;
  name: string;
  members: GroupMemberView[];
} {
  const groups = useSyncExternalStore(subscribeIrgatGroups, irgatGroupsView);
  const roster = useSyncExternalStore(subscribeIrgats, irgatsView);
  const roles = useMemberRoles(groupId, groups);
  return useMemo(() => {
    const group = groups.find((entry) => entry.id === groupId);
    if (!group) return { name: "Group chat", members: [] };
    return {
      group,
      name: irgatGroupName(group, roster),
      members: groupMembers(group, roster).map((irgat) => {
        const look = irgatLook(irgat);
        return {
          id: irgat.id,
          name: look.name,
          mascot: look.mascot,
          color: look.color,
          ...(roles.get(irgat.id) ? { role: roles.get(irgat.id) } : {}),
        };
      }),
    };
  }, [groupId, groups, roster, roles]);
}

/** Each member's role line from its SOUL.md, reloaded when a file changes. */
function useMemberRoles(groupId: string, groups: readonly IrgatGroup[]) {
  const [roles, setRoles] = useState<ReadonlyMap<string, string>>(new Map());
  const [filesVersion, setFilesVersion] = useState(0);
  useEffect(() => subscribeIrgatFiles(() => setFilesVersion((v) => v + 1)), []);
  useEffect(() => {
    const ids = groups.find((group) => group.id === groupId)?.memberIds ?? [];
    let current = true;
    void Promise.all(
      ids.map((id) =>
        loadIrgatFiles(id)
          .then((files) => [id, cacheSoulRole(id, files.soul)] as const)
          .catch(() => [id, undefined] as const),
      ),
    ).then((entries) => {
      if (!current) return;
      setRoles(
        new Map(
          entries.flatMap(([id, role]) => (role ? [[id, role] as const] : [])),
        ),
      );
    });
    return () => {
      current = false;
    };
  }, [groupId, groups, filesVersion]);
  return roles;
}

/** What was said in the room. */
export function useIrgatGroupMessages(
  groupId: string,
): readonly IrgatGroupMessage[] {
  return useSyncExternalStore(subscribeIrgatGroups, () =>
    irgatGroupMessagesView(groupId),
  );
}

/** Who is replying in the room now, and who is next. */
export function useIrgatGroupRun(
  runner: IrgatGroupRunner,
  groupId: string,
): GroupRunState {
  useSyncExternalStore(runner.subscribe, runner.snapshot);
  return runner.state(groupId);
}

/** Every room with a member replying or waiting to. */
export function useActiveIrgatGroups(runner: IrgatGroupRunner): ReadonlySet<string> {
  useSyncExternalStore(runner.subscribe, runner.snapshot);
  const key = runner.activeGroups().sort().join("|");
  return useMemo(() => new Set(key ? key.split("|") : []), [key]);
}

/** Rooms whose speaker waits on the user, for the rail's amber dot. */
export function useWaitingIrgatGroups(
  runner: IrgatGroupRunner,
): ReadonlySet<string> {
  useSyncExternalStore(runner.subscribe, runner.snapshot);
  const key = runner
    .activeGroups()
    .filter((groupId) => runner.state(groupId).hold?.kind === "blocked")
    .sort()
    .join("|");
  return useMemo(() => new Set(key ? key.split("|") : []), [key]);
}
