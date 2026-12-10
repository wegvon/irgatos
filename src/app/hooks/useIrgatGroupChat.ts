import { useEffect, useRef, useState } from "react";
import type { ControlOutcome } from "../../features/orchestration/model/orchestration";
import {
  newSession,
  type Attachment,
  type Session,
} from "../../features/sessions/model/session";
import {
  findIrgat,
  resolveIrgatChoice,
} from "../../features/irgats/model/irgat";
import { loadIrgatFiles } from "../../features/irgats/model/irgatFiles";
import { irgatWorkspaceCwd } from "../../features/irgats/model/irgatWorkspace";
import {
  markGroupSeat,
  unmarkGroupSeat,
} from "../../features/irgats/model/irgatGroupSeats";
import {
  IrgatGroupRunner,
  seatExtras,
  seatReply,
  type IrgatGroupHost,
} from "../../features/irgats/model/irgatGroupRunner";
import { removeSessionMailAccess } from "../../features/mail/model/mail";
import { removeIrgatSessionScope } from "../../features/irgats/model/irgatScope";
import type { IrgatGroupMessage } from "../../features/irgats/model/irgatGroups";

export type IrgatGroupChatHost = {
  sessions(): Session[];
  /** The member's own conversation, opened or created, for its model. */
  memberSession(irgatId: string): Promise<Session | undefined>;
  /** Adds a hidden session to the app's state. */
  add(session: Session): void;
  /** Sends a turn and resolves once it settles. */
  run(
    sessionId: string,
    prompt: string,
    attachments: Attachment[],
  ): Promise<ControlOutcome>;
  stop(sessionId: string): Promise<void>;
  /** Stops a session if it is busy, then deletes it. */
  remove(sessionId: string): Promise<void>;
  onReply?(groupId: string, message: IrgatGroupMessage): void;
};

/**
 * One member's turn runs in a hidden seat with the member's provider, model
 * and permissions. It is registered as that Irgat's group seat, so it stays
 * off the sidebar while its memory, approval rules and app CLI act as the
 * Irgat's, as in its own chat.
 */
export function groupRunnerHost(host: IrgatGroupChatHost): IrgatGroupHost {
  return {
    openSeat: async (irgatId, title, room) => {
      const own = await host.memberSession(irgatId);
      const irgat = findIrgat(irgatId);
      if (!own || !irgat) return undefined;
      // The seat starts in the Irgat's own folder, never the home folder.
      const cwd = await irgatWorkspaceCwd(irgatId, own.cwd);
      const latest = findIrgat(irgatId);
      if (!latest) return undefined;
      // Its own default model, else its main chat's.
      const choice = resolveIrgatChoice(latest, own);
      const seat: Session = {
        ...newSession(
          choice.harness,
          cwd,
          choice.model,
          choice.runtimeMode,
          choice.modelSettings,
        ),
        title,
        ephemeral: true,
        ...(choice.providerAccountId
          ? { providerAccountId: choice.providerAccountId }
          : {}),
      };
      markGroupSeat(seat.id, { ...room, irgatId });
      host.add(seat);
      return { seatId: seat.id, harness: seat.harness, model: seat.model };
    },
    files: loadIrgatFiles,
    run: (seatId, prompt, attachments) => host.run(seatId, prompt, attachments),
    reply: (seatId) =>
      seatReply(host.sessions().find((session) => session.id === seatId)),
    extras: (seatId) =>
      seatExtras(host.sessions().find((session) => session.id === seatId)),
    stop: (seatId) => host.stop(seatId),
    close: async (seatId) => {
      try {
        await host.remove(seatId);
      } finally {
        unmarkGroupSeat(seatId);
        // A seat's mailbox policy goes with it, so seats never pile up there.
        await removeSessionMailAccess(seatId).catch(() => undefined);
        await removeIrgatSessionScope(seatId).catch(() => undefined);
      }
    },
    onReply: (groupId, message) => host.onReply?.(groupId, message),
  };
}

/** The app's one runner for every group room. */
export function useIrgatGroupChat(host: IrgatGroupChatHost): IrgatGroupRunner {
  const hostRef = useRef(host);
  hostRef.current = host;
  const [runner] = useState(
    () => new IrgatGroupRunner(() => groupRunnerHost(hostRef.current)),
  );
  return runner;
}

/** How often a speaking seat is looked at between session changes. */
export const GROUP_WATCH_INTERVAL_MS = 5_000;

/**
 * Keeps the runner's blocked / stalled view of each speaker current: on
 * every session change, and on a timer while a seat is speaking, since a
 * stall is the absence of change.
 */
export function useIrgatGroupWatch(
  runner: IrgatGroupRunner,
  sessions: readonly Session[],
  current: () => readonly Session[],
): void {
  const currentRef = useRef(current);
  currentRef.current = current;
  useEffect(() => runner.observe(sessions), [runner, sessions]);
  useEffect(() => {
    const timer = setInterval(() => {
      if (runner.watching()) runner.observe(currentRef.current());
    }, GROUP_WATCH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [runner]);
}
