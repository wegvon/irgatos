import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { LAYER } from "../../../shared/lib/layers";
import { useRemoteMachines, useRemoteMachinesOnline } from "../model/connections";
import {
  COPY_STAGE_LABELS,
  copyErrorText,
  copyProjectToRemote,
  copyResultText,
  defaultRemoteParentDir,
  inspectProjectForCopy,
  type ProjectCopyInspection,
} from "../model/remoteProjectCopy";

type Status = { text: string; state: "running" | "done" | "error" };

/** Copies one local project to several connected machines at once, each
 * into an editable folder, optionally with the project's `.env` files. */
export function CopyProjectToRemoteDialog({
  path,
  onClose,
}: {
  path: string;
  onClose: () => void;
}) {
  const { machines, loaded } = useRemoteMachines();
  const online = useRemoteMachinesOnline(machines.map((machine) => machine.id));
  const [inspection, setInspection] = useState<ProjectCopyInspection>();
  const [inspectError, setInspectError] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [parents, setParents] = useState<Record<string, string>>({});
  const [copyEnv, setCopyEnv] = useState(false);
  const [statuses, setStatuses] = useState<Record<string, Status>>({});
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    void inspectProjectForCopy(path).then(
      (value) => alive.current && setInspection(value),
      (reason: unknown) => alive.current && setInspectError(copyErrorText(reason)),
    );
  }, [path]);

  const machineKey = machines.map((machine) => machine.id).join("\n");
  useEffect(() => {
    for (const machine of machines) {
      void defaultRemoteParentDir(machine).then(
        (dir) =>
          alive.current &&
          setParents((current) => (current[machine.id] ? current : { ...current, [machine.id]: dir })),
        () => {},
      );
    }
    // Only a changed machine list needs new defaults.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [machineKey]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const running = Object.values(statuses).some((status) => status.state === "running");
  const started = Object.keys(statuses).length > 0;
  const toggle = (id: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const setStatus = (id: string, status: Status) =>
    alive.current && setStatuses((current) => ({ ...current, [id]: status }));

  const start = () => {
    if (!inspection || running) return;
    const envFiles = copyEnv ? inspection.envFiles : [];
    for (const machine of machines.filter((entry) => selected.has(entry.id))) {
      const parentDir = parents[machine.id]?.trim();
      if (!parentDir) {
        setStatus(machine.id, { text: "Choose a destination folder", state: "error" });
        continue;
      }
      setStatus(machine.id, { text: COPY_STAGE_LABELS.preparing, state: "running" });
      void copyProjectToRemote({
        machine,
        path,
        parentDir,
        envFiles,
        onStage: (stage) =>
          setStatus(machine.id, { text: COPY_STAGE_LABELS[stage], state: "running" }),
      }).then(
        ({ result }) =>
          setStatus(machine.id, {
            text: copyResultText(machine.name, result),
            state: result.outcome === "dirty" ? "error" : "done",
          }),
        (reason: unknown) => setStatus(machine.id, { text: copyErrorText(reason), state: "error" }),
      );
    }
  };

  const onlineIds = machines.filter((machine) => online[machine.id] !== false).map((m) => m.id);

  return createPortal(
    <div className="fixed inset-0" style={{ zIndex: LAYER.dialog }}>
      <div className="absolute inset-0 z-0 bg-black/30" onMouseDown={onClose} />
      <form
        role="dialog"
        aria-modal="true"
        aria-label="Copy project to remote machines"
        onMouseDown={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault();
          start();
        }}
        className="absolute z-[1] left-1/2 top-[14%] flex max-h-[76vh] w-[min(520px,calc(100vw-24px))] -translate-x-1/2 flex-col gap-3 rounded-lg border border-content/10 bg-background-base dark:bg-content/5 p-4 shadow-xl backdrop-blur-xl"
      >
        <div className="flex flex-col gap-1">
          <h2 className="text-[13px] font-medium leading-tight text-content">
            Copy {inspection?.name ?? "project"} to remote machines
          </h2>
          <p className="text-[12px] leading-snug text-content/55">
            {inspection?.originUrl
              ? "Each machine clones it from its Git remote (or updates an existing clone). If that fails, the files are sent from this Mac."
              : "The project files are sent from this Mac, without generated folders such as node_modules."}
          </p>
        </div>
        {inspection?.originUrl && inspection.unsyncedChanges ? (
          <p className="text-[12px] leading-snug text-amber-400/90">
            This project has uncommitted or unpushed changes. Machines that clone it from Git
            won't get them; commit and push first to include them.
          </p>
        ) : null}
        {inspectError ? (
          <p role="alert" className="text-[12px] text-red-400/90">
            {inspectError}
          </p>
        ) : null}
        {loaded && !machines.length ? (
          <p className="text-[12px] text-content/55">No machines are connected yet.</p>
        ) : null}
        {machines.length > 1 ? (
          <button
            type="button"
            disabled={running}
            onClick={() => setSelected(new Set(onlineIds))}
            className="self-start rounded-md px-2 py-1 text-[12px] text-content/70 hover:bg-content/8 hover:text-content disabled:opacity-40"
          >
            Select all online
          </button>
        ) : null}
        <div className="flex min-h-0 flex-col gap-2 overflow-y-auto overscroll-contain">
          {machines.map((machine) => {
            const state = online[machine.id];
            const status = statuses[machine.id];
            return (
              <div key={machine.id} className="flex flex-col gap-1.5 rounded-md border border-content/10 p-2">
                <label className="flex items-center gap-2 text-[12px] text-content/85">
                  <input
                    type="checkbox"
                    checked={selected.has(machine.id)}
                    disabled={running}
                    onChange={() => toggle(machine.id)}
                  />
                  <span
                    aria-hidden
                    className={`size-1.5 rounded-full ${state === false ? "bg-red-400/80" : state ? "bg-emerald-400/80" : "bg-content/30"}`}
                  />
                  <span className="min-w-0 flex-1 truncate">{machine.name}</span>
                  <span className="text-[11px] text-content/45">
                    {state === false ? "Offline" : state ? "Online" : "Checking…"}
                  </span>
                </label>
                {selected.has(machine.id) ? (
                  <input
                    aria-label={`Destination folder on ${machine.name}`}
                    className="h-7 rounded-md border border-content/10 bg-content/3 px-2 font-mono text-[11.5px] text-content outline-none focus:border-content/25"
                    placeholder="/home/me/code"
                    value={parents[machine.id] ?? ""}
                    disabled={running}
                    spellCheck={false}
                    autoCorrect="off"
                    autoCapitalize="off"
                    autoComplete="off"
                    onChange={(event) =>
                      setParents((current) => ({ ...current, [machine.id]: event.target.value }))
                    }
                  />
                ) : null}
                {status ? (
                  <p
                    role={status.state === "error" ? "alert" : "status"}
                    className={`whitespace-pre-wrap break-words text-[11.5px] leading-snug ${
                      status.state === "error"
                        ? "text-red-400/90"
                        : status.state === "done"
                          ? "text-emerald-400/90"
                          : "text-content/60"
                    }`}
                  >
                    {status.text}
                  </p>
                ) : null}
              </div>
            );
          })}
        </div>
        {inspection?.envFiles.length ? (
          <label className="flex items-start gap-2 text-[12px] text-content/80">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={copyEnv}
              disabled={running}
              onChange={(event) => setCopyEnv(event.target.checked)}
            />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span>Copy local .env files (saved with owner-only access)</span>
              <span className="break-all font-mono text-[11px] text-content/50">
                {inspection.envFiles.join(", ")}
              </span>
              {inspection.envFilesTruncated ? (
                <span className="text-[11px] text-content/50">
                  More .env files exist; only these {inspection.envFiles.length} will be copied.
                </span>
              ) : null}
            </span>
          </label>
        ) : null}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md px-3 py-1.5 text-[12px] text-content/70 hover:bg-content/8 hover:text-content"
          >
            {started ? "Close" : "Cancel"}
          </button>
          <button
            type="submit"
            disabled={!inspection || running || selected.size === 0}
            className="rounded-md bg-selection px-3 py-1.5 text-[12px] font-medium hover:bg-selection-hover disabled:opacity-40"
          >
            {running ? "Copying…" : started ? "Copy again" : "Copy"}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
