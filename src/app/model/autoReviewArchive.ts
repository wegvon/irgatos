import type { HarnessId, Session } from "../../features/sessions/model/session";
import { sessionChildHarnesses } from "../../features/sessions/model/handoff";

export type ReviewerArchiveDeps = {
  /** Apply held harness output, so the saved transcript is complete. */
  flush: () => void;
  find: (sessionId: string) => Session | undefined;
  stop: (harness: HarnessId, sessionId: string) => Promise<void>;
  forget: (harness: HarnessId, sessionId: string) => Promise<void>;
  /** Save once as archived and drop from the live list; false when refused. */
  archive: (sessionId: string) => Promise<boolean>;
  /** The archive failed: make it an ordinary saved chat so nothing is lost. */
  keep: (sessionId: string) => void;
};

/** Ends a finished Auto Review reviewer: no agent left running, chat in Archived. */
export async function archiveReviewerSession(
  sessionId: string,
  deps: ReviewerArchiveDeps,
): Promise<void> {
  deps.flush();
  const open = deps.find(sessionId);
  if (open)
    await Promise.all(
      sessionChildHarnesses(open).map(async (harness) => {
        await deps.stop(harness, sessionId).catch(() => undefined);
        await deps.forget(harness, sessionId).catch(() => undefined);
      }),
    );
  const archived = await deps.archive(sessionId).catch((error: unknown) => {
    deps.keep(sessionId);
    throw error;
  });
  if (!archived) {
    deps.keep(sessionId);
    throw new Error("The reviewer chat could not be archived.");
  }
}
