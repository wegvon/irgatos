import type { Dispatch, RefObject, SetStateAction } from "react";
import { type WorkspaceTab, newTab } from "../../../features/workspace/model/layout";
import {
  type HarnessEvent,
  bindHarnessSession,
  canForkHarnessSession,
  forkHarnessSession,
} from "../../../integrations/harness";
import { type Block, type Session, sessionWorkCwd, newSession } from "../../../features/sessions/model/session";
import { upsertSession, wholeSessionBlocks } from "../../../features/sessions/data/sessionStore";
import { irgatForSession, updateIrgat } from "../../../features/irgats/model/irgat";
import { isFreeChatSession } from "../../../features/freechat/model/freeChat";
import { updateSessionState } from "../../model/sessionState";
import { createIrgatChildSession } from "../../../features/irgats/model/irgatWorkspace";
import { storedIrgatSessionTitle } from "../../../features/irgats/model/irgatStoredTitles";
import { canForkSession, forkedSession, planFork } from "../../../features/sessions/model/forkSession";

export type ForkSessionAtContext = {
  sessionsRef: RefObject<Session[]>;
  enqueueHarnessEvent: (sessionId: string, event: HarnessEvent) => void;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  onOpenIrgat: (irgatId: string, childId?: string) => Promise<void>;
  openFreeChat: (id?: string) => void;
  appendTab: (tab: WorkspaceTab, cwd?: string) => void;
  setActiveTabId: (id: string) => void;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
};

export async function forkSessionAt(
  ctx: ForkSessionAtContext,
  sourceId: string,
  turn?: Block[],
  reveal = true,
): Promise<Session | undefined> {
  const {
    sessionsRef,
    enqueueHarnessEvent,
    setSessions,
    onOpenIrgat,
    openFreeChat,
    appendTab,
    setActiveTabId,
    setComposerFocused,
  } = ctx;
  const loaded = sessionsRef.current.find((session) => session.id === sourceId);
  if (!loaded || !canForkSession(loaded)) return undefined;
  const source = loaded.irgatTranscript
    ? { ...loaded, blocks: await wholeSessionBlocks(loaded) }
    : loaded;
  const plan = planFork(source, turn);
  // The end of a running turn is not a place to cut yet.
  if (!plan || (source.busy && plan.nextPrompt == null)) return undefined;
  const owner = irgatForSession(source.id);
  const cwd = sessionWorkCwd(source);
  let providerSessionId: string | null = null;
  if (
    source.providerSessionId &&
    canForkHarnessSession(source.harness) &&
    (!source.busy || source.harness === "claude")
  ) {
    providerSessionId = await forkHarnessSession({
      harness: source.harness,
      sessionId: source.id,
      cwd,
      model: source.model,
      modelSettings: source.modelSettings,
      providerAccountId: source.providerAccountId,
      runtimeMode: source.runtimeMode,
      ephemeral: source.ephemeral === true,
      codexStore: owner ? "irgat" : undefined,
      providerSessionId: source.providerSessionId,
      keepTurns: plan.keepTurns,
      ...(plan.nextPrompt != null ? { nextPrompt: plan.nextPrompt } : {}),
      ...(plan.throughProviderTurnId
        ? { throughProviderTurnId: plan.throughProviderTurnId }
        : {}),
      onEvent: (event) => enqueueHarnessEvent(source.id, event),
    }).catch(() => null);
  }
  const fresh = owner
    ? createIrgatChildSession(
        owner.id,
        source,
        (id) =>
          sessionsRef.current.find((entry) => entry.id === id)?.title ??
          storedIrgatSessionTitle(id),
      )
    : newSession(
        source.harness,
        source.cwd,
        source.model,
        source.runtimeMode,
        source.modelSettings,
      );
  const session = forkedSession({
    source,
    plan,
    fresh,
    dividerId: crypto.randomUUID(),
    providerSessionId,
  });
  if (providerSessionId) {
    bindHarnessSession(
      session.harness,
      session.id,
      providerSessionId,
      cwd,
      session.providerAccountId,
    );
  }
  updateSessionState(sessionsRef, setSessions, (sessions) => [
    ...sessions,
    session,
  ]);
  if (owner) {
    // Like New chat: the roster lists this child, so store it first.
    try {
      await upsertSession(session);
    } catch (error) {
      updateIrgat(owner.id, (irgat) => ({
        ...irgat,
        childSessionIds: irgat.childSessionIds?.filter(
          (id) => id !== session.id,
        ),
      }));
      updateSessionState(sessionsRef, setSessions, (sessions) =>
        sessions.filter((entry) => entry.id !== session.id),
      );
      throw error;
    }
    if (reveal) await onOpenIrgat(owner.id, session.id);
  }
  if (!reveal) return session;
  if (owner) {
    // Opened on its Irgat's page above.
  } else if (isFreeChatSession(source)) openFreeChat(session.id);
  else {
    const tab = newTab(session.id);
    appendTab(tab, source.cwd);
    setActiveTabId(tab.id);
  }
  setComposerFocused(true);
  return session;
}
