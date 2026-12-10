import { respondSessionApproval } from "../../../features/local-engine/model/localEngineRouting";
import type { RefObject } from "react";
import type { SubmissionAcceptance } from "../../model/submissionAcceptance";
import type { ApprovalDecision } from "../../../integrations/harness";
import { projectName } from "../../../shared/lib/paths";
import type {
  Attachment,
  Block,
  Session,
} from "../../../features/sessions/model/session";
import {
  findIrgat,
  isIrgatSession,
} from "../../../features/irgats/model/irgat";
import { editIrgatFile } from "../../../features/irgats/model/irgatFiles";
import { takeRelayedApproval } from "../../../features/irgats/model/irgatHabits";
import { remoteSessionActions } from "../../../features/connections/model/remoteSessionActions";
import { remoteProjectFor } from "../../../features/connections/model/remoteProjects";
import {
  type RemoteRunning,
  answerRemoteRunning,
  remoteRunningTarget,
} from "../../../features/connections/model/remoteRunningSessions";
import { memoryDate } from "../../../features/irgats/model/irgatMemory";
import { approveProjectAccess } from "../../../features/irgats/model/irgatProjectAccess";
import {
  approveIrgatProposal,
  irgatProposalOutcome,
  withLearnedRule,
} from "../../../features/irgats/model/irgatProposal";
import type { SubmitOptions } from "./sessionHelpers";

export type AnswerApprovalContext = {
  remoteRunningRef: RefObject<RemoteRunning>;
  sessionsRef: RefObject<Session[]>;
  decideIrgatBlockRef: RefObject<
    (
      irgatId: string,
      blockId: string,
      decided: "allow" | "deny" | "cancelled",
    ) => void
  >;
  appendLiveRef: RefObject<
    (
      irgatId: string,
      block: Block,
      then?: (irgat: Session) => void,
      attempt?: number,
    ) => void
  >;
  submitSessionRef: RefObject<
    (
      sessionId: string,
      text: string,
      attachments?: Attachment[],
      options?: SubmitOptions,
    ) => SubmissionAcceptance
  >;
};

export function answerApproval(
  ctx: AnswerApprovalContext,
  sessionId: string,
  requestId: number,
  decision: ApprovalDecision,
) {
  const {
    remoteRunningRef,
    sessionsRef,
    decideIrgatBlockRef,
    appendLiveRef,
    submitSessionRef,
  } = ctx;
  // A request on another machine with no tab here is answered there.
  if (remoteRunningTarget(sessionId)) {
    void answerRemoteRunning(remoteRunningRef.current, sessionId, {
      type: "approve",
      requestId,
      decision,
    }).catch(() => {});
    return;
  }
  const session = sessionsRef.current.find((s) => s.id === sessionId);
  if (!session || session.worktreeRemoved) return;
  const projectRequest = session.blocks.find(
    (block) =>
      block.irgatProjectAccess && block.approval?.requestId === requestId,
  );
  if (projectRequest) {
    if (projectRequest.approval?.decided) return;
    const granted =
      decision === "allow" && approveProjectAccess(session, projectRequest);
    decideIrgatBlockRef.current(
      sessionId,
      projectRequest.id,
      granted ? "allow" : decision === "deny" ? "deny" : "cancelled",
    );
    if (granted) {
      const project = projectRequest.irgatProjectAccess!.project;
      appendLiveRef.current(
        sessionId,
        {
          id: crypto.randomUUID(),
          role: "system",
          text: `${projectName(project)} projesine erişim onaylandı.`,
        },
        (latest) => {
          // A newer user request supersedes the work this approval was for.
          if (
            latest.blocks
              .slice()
              .reverse()
              .find((block) => block.role === "user")?.id !==
            projectRequest.irgatProjectAccess?.userTurnId
          )
            return;
          void submitSessionRef.current(
            sessionId,
            `Irgatos: The user approved your access to ${JSON.stringify(project)}. It is now assigned to you. Continue the user's pending request using app sessions.start for requested project agents; do not substitute provider-native subagents.`,
            [],
            { internal: true },
          );
        },
      );
    }
    return;
  }
  const proposalRequest = session.blocks.find(
    (block) => block.irgatProposal && block.approval?.requestId === requestId,
  );
  if (proposalRequest) {
    if (proposalRequest.approval?.decided) return;
    const request = proposalRequest.irgatProposal!;
    // A rule for another Irgat's standing instructions, not a new Irgat.
    if (request.ruleFor) {
      const target = request.ruleFor;
      decideIrgatBlockRef.current(
        sessionId,
        proposalRequest.id,
        decision === "allow"
          ? "allow"
          : decision === "deny"
            ? "deny"
            : "cancelled",
      );
      const finish = (added: boolean, note: string) =>
        appendLiveRef.current(
          sessionId,
          { id: crypto.randomUUID(), role: "system", text: note },
          (latest) => {
            if (
              latest.blocks
                .slice()
                .reverse()
                .find((block) => block.role === "user")?.id !==
              request.userTurnId
            )
              return;
            void submitSessionRef.current(
              sessionId,
              irgatProposalOutcome(request, added),
              [],
              { internal: true },
            );
          },
        );
      if (decision !== "allow" || !findIrgat(target)) {
        finish(false, `${request.name} için kural eklenmedi.`);
        return;
      }
      void editIrgatFile(target, "soul", (soul) =>
        withLearnedRule(soul, request.instructions, memoryDate()),
      ).then(
        () => finish(true, `Kural ${request.name}'ın talimatlarına eklendi.`),
        () =>
          finish(
            false,
            `${request.name}'ın talimatları kaydedilemedi; kural eklenmedi.`,
          ),
      );
      return;
    }
    const created =
      decision === "allow"
        ? approveIrgatProposal(session, proposalRequest)
        : undefined;
    decideIrgatBlockRef.current(
      sessionId,
      proposalRequest.id,
      created ? "allow" : decision === "deny" ? "deny" : "cancelled",
    );
    appendLiveRef.current(
      sessionId,
      {
        id: crypto.randomUUID(),
        role: "system",
        text: created
          ? `${request.name} kuruldu; Irgat listesinde.`
          : decision === "allow"
            ? `${request.name} kurulamadı: bu adda bir Irgat zaten var ya da istek geçersiz.`
            : `${request.name} kurulmadı.`,
      },
      (latest) => {
        // A newer user request supersedes the work this proposal was for.
        if (
          latest.blocks
            .slice()
            .reverse()
            .find((block) => block.role === "user")?.id !== request.userTurnId
        )
          return;
        void submitSessionRef.current(
          sessionId,
          irgatProposalOutcome(request, !!created),
          [],
          { internal: true },
        );
      },
    );
    return;
  }
  // An approval a habit's hidden run asked for, put to the user in the
  // Irgat's chat: answer the run, and settle the question in the chat.
  if (isIrgatSession(sessionId)) {
    // The one still waiting; an older one the chat keeps may share its id.
    const asked = session.blocks.find(
      (block) =>
        block.irgatHabit &&
        block.approval?.requestId === requestId &&
        !block.approval.decided,
    );
    if (asked) {
      const relay = takeRelayedApproval(sessionId, requestId);
      const run = relay
        ? sessionsRef.current.find((s) => s.id === relay.runId)
        : undefined;
      if (relay && run)
        respondSessionApproval(run.harness, run.id, relay.requestId, decision);
      decideIrgatBlockRef.current(
        sessionId,
        relay?.blockId ?? asked.id,
        relay && run ? (decision === "deny" ? "deny" : "allow") : "cancelled",
      );
      return;
    }
  }
  if (remoteProjectFor(session.cwd)) {
    remoteSessionActions(sessionId)?.approve(requestId, decision);
    return;
  }
  respondSessionApproval(session.harness, sessionId, requestId, decision);
}
