import { message } from "@tauri-apps/plugin-dialog";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { type WorkspaceTab, newTab } from "../../../features/workspace/model/layout";
import { type Session, newSession } from "../../../features/sessions/model/session";
import { upsertSession } from "../../../features/sessions/data/sessionStore";
import {
  providerAccountLabel,
  DEFAULT_PROVIDER_ACCOUNT_ID,
  type ProviderAccountProvider,
} from "../../../features/providers/model/providerAccounts";
import { irgatForSession, updateIrgat } from "../../../features/irgats/model/irgat";
import { isFreeChatSession } from "../../../features/freechat/model/freeChat";
import { updateSessionState } from "../../model/sessionState";
import { createIrgatChildSession } from "../../../features/irgats/model/irgatWorkspace";
import { storedIrgatSessionTitle } from "../../../features/irgats/model/irgatStoredTitles";

export type SelectProviderAccountContext = {
  sessionsRef: RefObject<Session[]>;
  activeSessionIdRef: RefObject<string | undefined>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  onOpenIrgat: (irgatId: string, childId?: string) => Promise<void>;
  openFreeChat: (id?: string) => void;
  appendTab: (tab: WorkspaceTab, cwd?: string) => void;
  setActiveTabId: (id: string) => void;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
};

export function selectProviderAccount(
  ctx: SelectProviderAccountContext,
  provider: ProviderAccountProvider,
  accountId: string,
  sessionId?: string,
) {
  const {
    sessionsRef,
    activeSessionIdRef,
    setSessions,
    onOpenIrgat,
    openFreeChat,
    appendTab,
    setActiveTabId,
    setComposerFocused,
  } = ctx;
  const current = sessionsRef.current.find(
    (session) => session.id === (sessionId ?? activeSessionIdRef.current),
  );
  if (!current || current.harness !== provider) return;

  if (current.blocks.length === 0 && !current.busy) {
    if (current.providerAccountId === accountId) return;
    updateSessionState(sessionsRef, setSessions, (sessions) =>
      sessions.map((session) =>
        session.id === current.id
          ? { ...session, providerAccountId: accountId }
          : session,
      ),
    );
    return;
  }

  const currentId = current.providerAccountId ?? DEFAULT_PROVIDER_ACCOUNT_ID;
  if (currentId === accountId) return;

  // Provider thread ids are account-owned. Keep the current conversation
  // pinned to its account and open a clean one for the selected profile.
  const owner = irgatForSession(current.id);
  const session = {
    ...(owner
      ? createIrgatChildSession(
          owner.id,
          current,
          (id) =>
            sessionsRef.current.find((entry) => entry.id === id)?.title ??
            storedIrgatSessionTitle(id),
          {
            // "Coolify (Work)", not "Coolify (Home) (Work)" on a second switch.
            title: `${current.title.replace(/\s*\([^()]*\)$/, "")} (${providerAccountLabel(provider, accountId)})`,
            keepParentModel: true,
          },
        )
      : newSession(
          current.harness,
          current.cwd,
          current.model,
          current.runtimeMode,
          current.modelSettings,
        )),
    providerAccountId: accountId,
  };
  const tab = newTab(session.id);
  updateSessionState(sessionsRef, setSessions, (sessions) => [
    ...sessions,
    session,
  ]);
  if (owner) {
    // Like New chat: the roster lists this child, so store it before
    // opening, or a restart leaves a row with nothing behind it.
    void upsertSession(session).then(
      () => onOpenIrgat(owner.id, session.id),
      (error) => {
        updateIrgat(owner.id, (irgat) => ({
          ...irgat,
          childSessionIds: irgat.childSessionIds?.filter(
            (id) => id !== session.id,
          ),
        }));
        updateSessionState(sessionsRef, setSessions, (sessions) =>
          sessions.filter((entry) => entry.id !== session.id),
        );
        void message(String(error), {
          title: "Could not open a chat for this account",
          kind: "error",
        });
      },
    );
  } else if (isFreeChatSession(current)) openFreeChat(session.id);
  else {
    appendTab(tab, current.cwd);
    setActiveTabId(tab.id);
  }
  setComposerFocused(true);
}
