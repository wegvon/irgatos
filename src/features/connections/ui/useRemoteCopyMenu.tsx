import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { LAYER } from "../../../shared/lib/layers";
import { X } from "../../../shared/ui/icons";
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

const PREFIX = "remote-copy:";
export const REMOTE_COPY_OPTIONS = `${PREFIX}options`;

type Toast = { id: number; text: string; state: "running" | "done" | "error" };

/** The project menu's "Copy to remote machine" submenu, its 1-click copies
 * (shown as toasts) and the multi-machine dialog. `menuPath` is the project
 * whose menu is open, if any. */
export function useRemoteCopyMenu(menuPath: string | undefined) {
  const local = menuPath !== undefined && !isRemoteProjectPath(menuPath);
  const { machines } = useRemoteMachines();
  const online = useRemoteMachinesOnline(local ? machines.map((machine) => machine.id) : []);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [dialogPath, setDialogPath] = useState<string>();
  const sequence = useRef(0);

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

  const update = (id: number, toast: Omit<Toast, "id">) =>
    setToasts((current) => current.map((entry) => (entry.id === id ? { id, ...toast } : entry)));

  /** Handles a picked menu action; false when it is not one of ours. */
  const pick = (action: string, path: string): boolean => {
    if (!action.startsWith(PREFIX)) return false;
    if (action === REMOTE_COPY_OPTIONS) {
      setDialogPath(path);
      return true;
    }
    const machine = machines.find((entry) => `${PREFIX}${entry.id}` === action);
    if (!machine) return true;
    const id = ++sequence.current;
    setToasts((current) => [
      ...current,
      { id, text: `${machine.name}: ${COPY_STAGE_LABELS.preparing}`, state: "running" },
    ]);
    void defaultRemoteParentDir(machine)
      .then((parentDir) =>
        copyProjectToRemote({
          machine,
          path,
          parentDir,
          onStage: (stage) =>
            update(id, { text: `${machine.name}: ${COPY_STAGE_LABELS[stage]}`, state: "running" }),
        }),
      )
      .then(
        ({ result }) =>
          update(id, {
            text: copyResultText(machine.name, result),
            state: result.outcome === "dirty" ? "error" : "done",
          }),
        (reason: unknown) =>
          update(id, { text: `${machine.name}: ${copyErrorText(reason)}`, state: "error" }),
      );
    return true;
  };

  // Finished copies fade after a while; failures stay until dismissed.
  useEffect(() => {
    if (!toasts.some((toast) => toast.state === "done")) return;
    const timer = setTimeout(
      () => setToasts((current) => current.filter((toast) => toast.state !== "done")),
      6000,
    );
    return () => clearTimeout(timer);
  }, [toasts]);

  const element: ReactNode = (
    <>
      {toasts.length
        ? createPortal(
            <div
              className="pointer-events-none fixed bottom-4 right-4 flex w-[min(360px,calc(100vw-32px))] flex-col gap-2"
              style={{ zIndex: LAYER.toast }}
            >
              {toasts.map((toast) => (
                <div
                  key={toast.id}
                  role={toast.state === "error" ? "alert" : "status"}
                  className={`pointer-events-auto flex items-start gap-2 rounded-xl border bg-background-base px-3 py-2 text-[12px] shadow-xl shadow-black/30 ${
                    toast.state === "error"
                      ? "border-red-400/30 text-red-300"
                      : "border-content/12 text-content/85"
                  }`}
                >
                  <span className="min-w-0 flex-1 break-words">{toast.text}</span>
                  {toast.state !== "running" ? (
                    <button
                      type="button"
                      aria-label="Dismiss"
                      onClick={() =>
                        setToasts((current) => current.filter((entry) => entry.id !== toast.id))
                      }
                      className="shrink-0 rounded p-0.5 text-content/50 hover:bg-content/8 hover:text-content"
                    >
                      <X className="size-3" />
                    </button>
                  ) : null}
                </div>
              ))}
            </div>,
            document.body,
          )
        : null}
      {dialogPath ? (
        <CopyProjectToRemoteDialog path={dialogPath} onClose={() => setDialogPath(undefined)} />
      ) : null}
    </>
  );

  return { submenu, pick, element, dialogOpen: dialogPath !== undefined };
}
