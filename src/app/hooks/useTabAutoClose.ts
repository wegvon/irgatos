import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import {
  type RemoteRunning,
  withRemoteRunning,
} from "../../features/connections/model/remoteRunningSessions";
import { useToasts } from "../../features/connections/ui/useToasts";
import { orchestrator } from "../../features/orchestration/model/orchestration";
import { hasUnsentComposerInput } from "../../features/sessions/model/draftCache";
import type { Session } from "../../features/sessions/model/session";
import type { WorkspaceTab } from "../../features/workspace/model/layout";
import {
  loadTabAutoClose,
  TAB_AUTO_CLOSE_CAP,
  tabAutoCloseIdleMs,
  tabsToAutoClose,
} from "../../features/workspace/model/tabAutoClose";
import { approvalSessionIdsOf, busySessionIdsOf } from "./useSessionStatus";

const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const STARTUP_SWEEP_DELAY_MS = 3000;
const CAP_SWEEP_DELAY_MS = 1000;

/**
 * Closes idle workspace tabs through the normal batch close. Reads tabs and
 * sessions through refs on a timer, so streaming replies never re-run it.
 */
export function useTabAutoClose({
  tabs,
  activeTabId,
  tabsRef,
  sessionsRef,
  activeTabIdRef,
  unseenFinishedIds,
  openingSessionIds,
  remoteRunningRef,
  onCloseTabs,
}: {
  tabs: WorkspaceTab[];
  activeTabId: string;
  tabsRef: RefObject<WorkspaceTab[]>;
  sessionsRef: RefObject<Session[]>;
  activeTabIdRef: RefObject<string>;
  unseenFinishedIds: ReadonlySet<string>;
  openingSessionIds: RefObject<Set<string>>;
  remoteRunningRef: RefObject<RemoteRunning>;
  onCloseTabs: (
    ids: string[],
    fallbackId: string,
    opts?: { confirmed?: boolean },
  ) => void;
}) {
  const visitedAt = useRef(new Map<string, number>());
  const [runStartedAt] = useState(Date.now);
  // Restored tabs are known but not visited: their age comes from their chats.
  const knownTabIds = useRef<Set<string> | null>(null);
  const unseenRef = useRef(unseenFinishedIds);
  unseenRef.current = unseenFinishedIds;
  const toasts = useToasts();
  const pushNotice = useRef(toasts.push);
  pushNotice.current = toasts.push;

  useEffect(() => {
    const now = Date.now();
    const known = knownTabIds.current;
    const next = new Set<string>();
    for (const tab of tabs) {
      next.add(tab.id);
      if (known && !known.has(tab.id)) visitedAt.current.set(tab.id, now);
    }
    for (const id of visitedAt.current.keys()) {
      if (!next.has(id)) visitedAt.current.delete(id);
    }
    knownTabIds.current = next;
  }, [tabs]);

  const previousActive = useRef(activeTabId);
  useEffect(() => {
    const now = Date.now();
    visitedAt.current.set(previousActive.current, now);
    visitedAt.current.set(activeTabId, now);
    previousActive.current = activeTabId;
  }, [activeTabId]);

  const sweep = useCallback(() => {
    const tabs = tabsRef.current;
    const activeId = activeTabIdRef.current;
    const sessions = withRemoteRunning(
      sessionsRef.current,
      remoteRunningRef.current,
    );
    const protectedIds = new Set<string>([
      ...busySessionIdsOf(sessions),
      ...approvalSessionIdsOf(sessions),
      ...unseenRef.current,
      ...openingSessionIds.current,
    ]);
    for (const run of orchestrator.snapshot()) {
      if (run.status === "active" || run.status === "paused") {
        protectedIds.add(run.leadId);
        for (const task of run.tasks) {
          if (task.sessionId) protectedIds.add(task.sessionId);
        }
      }
    }
    const closing = tabsToAutoClose({
      tabs,
      sessions,
      activeTabId: activeId,
      visitedAt: visitedAt.current,
      runStartedAt,
      now: Date.now(),
      idleMs: tabAutoCloseIdleMs(loadTabAutoClose()),
      protectedSessionIds: protectedIds,
      hasUnsentInput: hasUnsentComposerInput,
    });
    if (closing.length === 0) return;
    const closingIds = new Set(closing);
    const fallback = tabs.some((tab) => tab.id === activeId)
      ? activeId
      : tabs.find((tab) => !closingIds.has(tab.id))?.id;
    if (!fallback) return;
    onCloseTabs(closing, fallback, { confirmed: true });
    pushNotice.current(
      closing.length === 1
        ? "Closed 1 idle tab. Its chat is still in the sidebar."
        : `Closed ${closing.length} idle tabs. Their chats are still in the sidebar.`,
      "done",
    );
  }, [
    activeTabIdRef,
    onCloseTabs,
    openingSessionIds,
    remoteRunningRef,
    runStartedAt,
    sessionsRef,
    tabsRef,
  ]);
  const sweepRef = useRef(sweep);
  sweepRef.current = sweep;

  // The workspace is restored before the app mounts; sweep once it has painted.
  useEffect(() => {
    const startup = window.setTimeout(
      () => sweepRef.current(),
      STARTUP_SWEEP_DELAY_MS,
    );
    const interval = window.setInterval(
      () => sweepRef.current(),
      SWEEP_INTERVAL_MS,
    );
    return () => {
      window.clearTimeout(startup);
      window.clearInterval(interval);
    };
  }, []);

  const overCap = tabs.length > TAB_AUTO_CLOSE_CAP;
  const tabCount = tabs.length;
  useEffect(() => {
    if (!overCap) return;
    const timer = window.setTimeout(
      () => sweepRef.current(),
      CAP_SWEEP_DELAY_MS,
    );
    return () => window.clearTimeout(timer);
  }, [overCap, tabCount]);

  return toasts.element;
}
