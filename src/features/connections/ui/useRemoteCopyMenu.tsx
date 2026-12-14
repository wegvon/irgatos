import { useState, type ReactNode } from "react";
import { isRemoteProjectPath } from "../../projects/model/recents";
import type { ExplorerMenuItem } from "../../files/ui/ExplorerMenu";
import { useRemoteMachines, useRemoteMachinesOnline } from "../model/connections";
import {
  COPY_STAGE_LABELS,
  copyErrorText,
  copyProjectToRemote,
  copyResultText,
  defaultRemoteParentDir,
} from "../model/remoteProjectCopy";
import { CopyProjectToRemoteDialog } from "./CopyProjectToRemoteDialog";
import { useToasts } from "./useToasts";

const PREFIX = "remote-copy:";
export const REMOTE_COPY_OPTIONS = `${PREFIX}options`;

/** The project menu's "Copy to remote machine" submenu, its 1-click copies
 * (shown as toasts) and the multi-machine dialog. `menuPath` is the project
 * whose menu is open, if any. */
export function useRemoteCopyMenu(menuPath: string | undefined) {
  const local = menuPath !== undefined && !isRemoteProjectPath(menuPath);
  const { machines } = useRemoteMachines();
  const online = useRemoteMachinesOnline(local ? machines.map((machine) => machine.id) : []);
  const toasts = useToasts();
  const [dialogPath, setDialogPath] = useState<string>();

  const submenu: ExplorerMenuItem[] | undefined =
    local && machines.length > 0
      ? [
          ...machines.map((machine) => ({
            kind: "item" as const,
            id: `${PREFIX}${machine.id}`,
            label: machine.name,
            disabled: online[machine.id] === false,
            description:
              online[machine.id] === false
                ? "Offline"
                : online[machine.id] === undefined
                  ? "Checking…"
                  : undefined,
          })),
          { kind: "sep" as const },
          { kind: "item" as const, id: REMOTE_COPY_OPTIONS, label: "Copy to multiple / options…" },
        ]
      : undefined;

  /** Handles a picked menu action; false when it is not one of ours. */
  const pick = (action: string, path: string): boolean => {
    if (!action.startsWith(PREFIX)) return false;
    if (action === REMOTE_COPY_OPTIONS) {
      setDialogPath(path);
      return true;
    }
    const machine = machines.find((entry) => `${PREFIX}${entry.id}` === action);
    if (!machine) return true;
    const id = toasts.push(`${machine.name}: ${COPY_STAGE_LABELS.preparing}`);
    void defaultRemoteParentDir(machine)
      .then((parentDir) =>
        copyProjectToRemote({
          machine,
          path,
          parentDir,
          onStage: (stage) =>
            toasts.update(id, `${machine.name}: ${COPY_STAGE_LABELS[stage]}`, "running"),
        }),
      )
      .then(
        ({ result }) =>
          toasts.update(
            id,
            copyResultText(machine.name, result),
            result.outcome === "dirty" ? "error" : "done",
          ),
        (reason: unknown) => toasts.update(id, `${machine.name}: ${copyErrorText(reason)}`, "error"),
      );
    return true;
  };

  const element: ReactNode = (
    <>
      {toasts.element}
      {dialogPath ? (
        <CopyProjectToRemoteDialog path={dialogPath} onClose={() => setDialogPath(undefined)} />
      ) : null}
    </>
  );

  return { submenu, pick, element, dialogOpen: dialogPath !== undefined };
}
