import type { Dispatch, RefObject, SetStateAction } from "react";
import type { Session } from "../../../features/sessions/model/session";
import type { synchronizeProjectLocation } from "../../../features/projects/model/projectLocation";
import type { createEditedResendCoordinator } from "../../../features/sessions/model/editLastTurn";
import type { createCompletionGateController } from "../../../features/sessions/model/completionGate";
import type { AutoReviewController } from "../../../features/code-pipeline/model/autoReview";
import type { useWorkspaceNavigation } from "../../hooks/useWorkspaceNavigation";
import type { HarnessEventQueue } from "../../model/harnessFlush";
import type { LocalEngineUpdateQueue } from "../../model/localEngineFlush";
import type { Submit } from "./sessionHelpers";

/** What a turn reads and changes while it starts, streams and settles. */
export type SessionTurnContext = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  /** Bumped per session when a turn starts or stops; stale callbacks bail. */
  turnGen: RefObject<Map<string, number>>;
  flushHarnessEvents: HarnessEventQueue["flush"];
  enqueueHarnessEvent: HarnessEventQueue["enqueue"];
  enqueueEngineUpdate: LocalEngineUpdateQueue["enqueue"];
  flushEngineUpdates: LocalEngineUpdateQueue["flushSession"];
  projectLocationSyncs: RefObject<
    Map<string, ReturnType<typeof synchronizeProjectLocation>>
  >;
  dismissNoticesForContinuedSession: (sessionId: string) => void;
  editedResends: ReturnType<typeof createEditedResendCoordinator>;
  completionGate: ReturnType<typeof createCompletionGateController>;
  autoReview?: AutoReviewController;
  removingSessionIds: RefObject<Set<string>>;
  removingWorktreePaths: RefObject<Set<string>>;
  switchingWorktrees: RefObject<Map<string, string>>;
  workspacePins: RefObject<Map<string, string>>;
  workspaceNavigation: Pick<
    ReturnType<typeof useWorkspaceNavigation>,
    "isSwitching"
  >;
  submitSessionRef: RefObject<Submit>;
  submitAfterProjectSyncRef: RefObject<Submit>;
  applyProjectLocationChange: (from: string, to: string) => Promise<void>;
  activeSessionIdRef: RefObject<string | undefined>;
};
