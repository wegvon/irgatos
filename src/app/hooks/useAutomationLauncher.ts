import { useCallback, useEffect, useRef } from "react";
import {
  launchAutomationRun,
  type LaunchAutomationRunContext,
} from "../controllers/sessionController";
import {
  adoptAutomationRuns,
  claimDueAutomations,
  listAutomations,
  subscribeAutomations,
  unlaunchableHeldRuns,
  type Automation,
  type AutomationRun,
} from "../../features/automations/model/automations";
import { usageLimitRegistry } from "../../features/quotas/model/usageLimitStore";
import type { LinkedWorkItem } from "../../features/sessions/model/session";

type HeldRuns = LaunchAutomationRunContext["heldAutomationRuns"]["current"];

export type AutomationLauncherOptions = Omit<
  LaunchAutomationRunContext,
  "heldAutomationRuns" | "automationSessionReservations"
>;

/**
 * Launches automation runs: due ones every 30 seconds and when the window
 * shows, runs a closed window left behind, and runs held by a usage limit
 * once their hold ends.
 */
export function useAutomationLauncher({
  ensureOpenSession,
  sessionsRef,
  setSessions,
  appendTab,
  setActiveTabId,
  setComposerFocused,
  tabsRef,
  focusOpenSession,
  setSearchViewOpen,
  setInboxViewOpen,
  setNotesViewOpen,
  setAutomationsViewOpen,
  setKanbanViewOpen,
  setFleetViewOpen,
  setSidebarTab,
  submitSession,
}: AutomationLauncherOptions) {
  const automationSessionReservations = useRef(new Set<string>());
  const heldAutomationRuns = useRef<HeldRuns>(new Map());

  const launchAutomation = useCallback(
    (
      automation: Automation,
      run: AutomationRun,
      reveal = false,
      prompt = run.prompt ?? automation.prompt,
      sourceWorkItem?: LinkedWorkItem,
      force = false,
    ) =>
      launchAutomationRun(
        {
          heldAutomationRuns,
          automationSessionReservations,
          ensureOpenSession,
          sessionsRef,
          setSessions,
          appendTab,
          setActiveTabId,
          setComposerFocused,
          tabsRef,
          focusOpenSession,
          setSearchViewOpen,
          setInboxViewOpen,
          setNotesViewOpen,
          setAutomationsViewOpen,
          setKanbanViewOpen,
          setFleetViewOpen,
          setSidebarTab,
          submitSession,
        },
        automation,
        run,
        reveal,
        prompt,
        sourceWorkItem,
        force,
      ),
    [
      appendTab,
      ensureOpenSession,
      focusOpenSession,
      sessionsRef,
      setActiveTabId,
      setAutomationsViewOpen,
      setComposerFocused,
      setFleetViewOpen,
      setInboxViewOpen,
      setKanbanViewOpen,
      setNotesViewOpen,
      setSearchViewOpen,
      setSessions,
      setSidebarTab,
      submitSession,
      tabsRef,
    ],
  );

  // Held runs go once their hold ends, or right away on Run anyway.
  useEffect(() => {
    const drain = () => {
      for (const item of usageLimitRegistry.takeReadyWork()) {
        const held = heldAutomationRuns.current.get(item.id);
        heldAutomationRuns.current.delete(item.id);
        if (!held) continue;
        void launchAutomation(
          held.automation,
          held.run,
          false,
          held.prompt,
          held.sourceWorkItem,
          true,
        ).catch(() => undefined);
      }
    };
    drain();
    return usageLimitRegistry.subscribe(drain);
  }, [launchAutomation]);

  // A held run whose automation is turned off or deleted stops waiting.
  useEffect(() => {
    const prune = () => {
      if (heldAutomationRuns.current.size === 0) return;
      void listAutomations()
        .then((automations) => {
          for (const id of unlaunchableHeldRuns(
            heldAutomationRuns.current,
            automations,
          )) {
            heldAutomationRuns.current.delete(id);
            usageLimitRegistry.dropWork(id);
          }
        })
        .catch(() => undefined);
    };
    return subscribeAutomations(prune);
  }, []);

  // Runs left by a closed window are adopted here; restart recovery already
  // happened once in the backend, so opening a window never touches runs
  // another window owns.
  const adoptOrphanedAutomationRuns = useCallback(async () => {
    for (const item of await adoptAutomationRuns()) {
      void launchAutomation(
        item.automation,
        item.run,
        false,
        item.run.prompt ?? item.automation.prompt,
      ).catch(() => undefined);
    }
  }, [launchAutomation]);

  useEffect(() => {
    let disposed = false;
    let evaluating = false;
    const evaluate = async () => {
      if (disposed || evaluating) return;
      evaluating = true;
      try {
        await adoptOrphanedAutomationRuns();
        const due = await claimDueAutomations();
        for (const item of due) {
          if (disposed) break;
          void launchAutomation(item.automation, item.run).catch(() => undefined);
        }
      } catch {
        // Scheduling retries on the next tick; individual claimed runs record
        // launch failures in launchAutomation.
      } finally {
        evaluating = false;
      }
    };
    void evaluate();
    const timer = window.setInterval(() => void evaluate(), 30_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") void evaluate();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [adoptOrphanedAutomationRuns, launchAutomation]);

  return launchAutomation;
}
