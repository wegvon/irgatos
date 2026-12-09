import { useEffect, useMemo, useState } from "react";
import { irgatLook, listIrgats } from "../model/irgat";
import {
  loadTasks,
  subscribeIrgatTasks,
  type IrgatTask,
} from "../model/irgatTasks";

const REFRESH_MS = 30_000;

/** Each Irgat's tasks as last loaded, so switching back shows them at once. */
const loaded = new Map<string, IrgatTask[]>();

/**
 * One Irgat's task ledger, read again on any write to its files, on focus
 * and every half minute so a wake-up's changes show without a reload.
 */
export function useTaskLedger(irgatId: string): {
  tasks: IrgatTask[] | undefined;
  error: boolean;
} {
  const [tasks, setTasks] = useState<IrgatTask[] | undefined>(() => loaded.get(irgatId));
  const [error, setError] = useState(false);
  useEffect(() => {
    let live = true;
    setTasks(loaded.get(irgatId));
    const refresh = () =>
      void loadTasks(irgatId).then(
        (next) => {
          if (!live) return;
          loaded.set(irgatId, next);
          setError(false);
          setTasks((current) =>
            JSON.stringify(current) === JSON.stringify(next) ? current : next,
          );
        },
        () => live && setError(true),
      );
    refresh();
    const stop = subscribeIrgatTasks(refresh);
    window.addEventListener("focus", refresh);
    const timer = window.setInterval(refresh, REFRESH_MS);
    return () => {
      live = false;
      stop();
      window.removeEventListener("focus", refresh);
      window.clearInterval(timer);
    };
  }, [irgatId]);
  return { tasks, error };
}

/** A task waiting on the user, as Fleet's Needs you lists it. */
export type WaitingUserTask = {
  irgatId: string;
  irgatSessionId?: string;
  irgatName: string;
  color: string;
  task: IrgatTask;
};

/** Tasks across every Irgat that wait on the user, the longest waiting first. */
export function waitingUserTasks(
  lists: readonly (Omit<WaitingUserTask, "task"> & { tasks: readonly IrgatTask[] })[],
): WaitingUserTask[] {
  return lists
    .flatMap(({ tasks, ...irgat }) =>
      tasks
        .filter((task) => task.status === "waiting_user")
        .map((task) => ({ ...irgat, task })),
    )
    .sort((a, b) => Date.parse(a.task.updatedAt) - Date.parse(b.task.updatedAt));
}

/** One Irgat's whole ledger, with who it belongs to. */
export type IrgatTaskList = Omit<WaitingUserTask, "task"> & {
  paused?: boolean;
  tasks: readonly IrgatTask[];
};

/** Every Irgat's ledger, read again on writes, on focus and every half minute. */
export function useIrgatTaskLists(): IrgatTaskList[] {
  const [lists, setLists] = useState<IrgatTaskList[]>([]);
  useEffect(() => {
    let live = true;
    const refresh = async () => {
      const next = await Promise.all(
        listIrgats().map(async (irgat) => ({
          irgatId: irgat.id,
          ...(irgat.sessionId ? { irgatSessionId: irgat.sessionId } : {}),
          irgatName: irgatLook(irgat).name,
          color: irgat.color,
          ...(irgat.paused ? { paused: true } : {}),
          tasks: await loadTasks(irgat.id).catch(() => [] as IrgatTask[]),
        })),
      );
      if (!live) return;
      setLists((current) =>
        JSON.stringify(current) === JSON.stringify(next) ? current : next,
      );
    };
    const run = () =>
      void refresh().catch((error) => console.warn("Could not check Irgat tasks", error));
    run();
    const stop = subscribeIrgatTasks(run);
    window.addEventListener("focus", run);
    const timer = window.setInterval(run, REFRESH_MS);
    return () => {
      live = false;
      stop();
      window.removeEventListener("focus", run);
      window.clearInterval(timer);
    };
  }, []);
  return lists;
}

/** Fleet's view of every Irgat's waiting_user tasks; nothing else asks for attention. */
export function useWaitingUserTasks(): WaitingUserTask[] {
  const lists = useIrgatTaskLists();
  return useMemo(() => waitingUserTasks(lists), [lists]);
}
