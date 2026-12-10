import {
  useCallback,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import {
  useActiveIrgatGroups,
  useIrgatGroupRun,
  useWaitingIrgatGroups,
} from "../../features/irgats/hooks/useIrgatGroup";
import {
  findIrgatGroup,
  irgatGroupName,
  irgatGroupOfView,
  irgatGroupViewKey,
  removeIrgatGroup,
} from "../../features/irgats/model/irgatGroups";
import { ensureIrgatSession } from "../../features/irgats/model/irgatWorkspace";
import { deleteSession } from "../../features/sessions/data/sessionStore";
import { sessionChildHarnesses } from "../../features/sessions/model/handoff";
import {
  newDefaultSession,
  type Session,
} from "../../features/sessions/model/session";
import { forgetHarnessSession } from "../../integrations/harness";
import { homeDir } from "../../platform/tauri/fs";
import type { Submit } from "../controllers/sessionController";
import { submitWithSettlement } from "../model/managedSubmission";
import type { SubmissionAcceptance } from "../model/submissionAcceptance";
import { useIrgatGroupChat, useIrgatGroupWatch } from "./useIrgatGroupChat";
import type { useTurnStopControls } from "./useTurnStopControls";

type IrgatGroupRoomsOptions = {
  sessions: Session[];
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  irgatViewId: string | null;
  irgatViewIdRef: RefObject<string | null>;
  closeIrgatView: () => void;
  ensureOpenSession: (sessionId: string) => Promise<Session | null>;
  submitSession: (...args: Parameters<Submit>) => SubmissionAcceptance;
  onStop: ReturnType<typeof useTurnStopControls>["onStop"];
  stopSessionForRemoval: (sessionId: string) => Promise<Session | undefined>;
};

/**
 * Group rooms where several Irgats talk: the running rooms, the one open in
 * the Irgat view and its speaking seat, and deleting a room.
 */
export function useIrgatGroupRooms({
  sessions,
  sessionsRef,
  setSessions,
  irgatViewId,
  irgatViewIdRef,
  closeIrgatView,
  ensureOpenSession,
  submitSession,
  onStop,
  stopSessionForRemoval,
}: IrgatGroupRoomsOptions) {
  const stopSessionRef = useRef(onStop);
  stopSessionRef.current = onStop;

  const irgatGroups = useIrgatGroupChat({
    sessions: () => sessionsRef.current,
    memberSession: (irgatId) =>
      ensureIrgatSession(irgatId, {
        home: homeDir,
        load: ensureOpenSession,
        create: (path) => newDefaultSession(path),
        add: (created) => {
          sessionsRef.current = [...sessionsRef.current, created];
          setSessions(sessionsRef.current);
        },
      }),
    add: (session) => {
      sessionsRef.current = [...sessionsRef.current, session];
      setSessions(sessionsRef.current);
    },
    run: (id, prompt, attachments) =>
      new Promise((resolve) => {
        void submitWithSettlement({
          submit: (onSettled) =>
            submitSession(id, prompt, attachments, { onSettled }),
          onSettled: resolve,
          rejectionMessage: "The group reply could not start.",
        });
      }),
    stop: async (id) => {
      await stopSessionRef.current(id);
    },
    remove: async (id) => {
      const open = await stopSessionForRemoval(id);
      if (open)
        await Promise.all(
          sessionChildHarnesses(open).map((harness) =>
            forgetHarnessSession(harness, id),
          ),
        );
      await deleteSession(id, []);
      sessionsRef.current = sessionsRef.current.filter(
        (session) => session.id !== id,
      );
      setSessions(sessionsRef.current);
    },
  });
  useIrgatGroupWatch(irgatGroups, sessions, () => sessionsRef.current);
  const activeIrgatGroups = useActiveIrgatGroups(irgatGroups);
  const waitingIrgatGroups = useWaitingIrgatGroups(irgatGroups);
  const openIrgatGroupId = irgatGroupOfView(irgatViewId);
  const openIrgatGroupRun = useIrgatGroupRun(
    irgatGroups,
    openIrgatGroupId ?? "",
  );
  const openIrgatGroupSeatId = openIrgatGroupRun.speaking?.seatId;
  const openIrgatGroupSeat = openIrgatGroupSeatId
    ? sessions.find((session) => session.id === openIrgatGroupSeatId)
    : undefined;
  /** Deletes the room and what was said in it; its members stay. */
  const onDeleteIrgatGroup = useCallback(
    async (groupId: string) => {
      const group = findIrgatGroup(groupId);
      if (!group) return;
      const confirmed = await ask(
        `Delete the group chat “${irgatGroupName(group)}”? What was said in it will be deleted. Its Irgats stay. This can’t be undone.`,
        { title: "Irgatos", kind: "warning" },
      );
      if (!confirmed) return;
      await irgatGroups.forget(groupId);
      if (irgatViewIdRef.current === irgatGroupViewKey(groupId))
        closeIrgatView();
      removeIrgatGroup(groupId);
    },
    [irgatGroups, irgatViewIdRef, closeIrgatView],
  );

  return {
    stopSessionRef,
    irgatGroups,
    activeIrgatGroups,
    waitingIrgatGroups,
    openIrgatGroupId,
    openIrgatGroupSeat,
    onDeleteIrgatGroup,
  };
}
