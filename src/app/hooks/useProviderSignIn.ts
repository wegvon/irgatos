import { useEffect, useMemo, useState } from "react";
import { providerSignInRequestKey } from "../controllers/sessionController";
import {
  isLiveHarness,
  latestTurnNeedsHarnessLogin,
  refreshHarnessCatalogs,
} from "../../integrations/harness";
import { supportsHarnessLogin } from "../../integrations/harness/core/authSupport";
import { DEFAULT_PROVIDER_ACCOUNT_ID } from "../../features/providers/model/providerAccounts";
import type { HarnessId, Session } from "../../features/sessions/model/session";
import type { RateLimitProvider } from "../../features/providers/model/rateLimits";

export type ProviderSignInRequest = {
  key: string;
  sessionId: string;
  harness: HarnessId;
};

/** The sign-in prompt a session's last turn asks for, if its harness has one. */
export function providerSignInRequestOf(
  session: Session | undefined,
): ProviderSignInRequest | null {
  if (
    !session ||
    !supportsHarnessLogin(session.harness) ||
    !latestTurnNeedsHarnessLogin(session.blocks)
  ) {
    return null;
  }
  return {
    key: providerSignInRequestKey(session),
    sessionId: session.id,
    harness: session.harness,
  };
}

/** The providers whose usage the footer shows for a session's harness. */
export function usageProvidersFor(
  harness: HarnessId | undefined,
): RateLimitProvider[] {
  if (
    harness === "claude" ||
    harness === "codex" ||
    harness === "opencode" ||
    harness === "devin"
  ) {
    return [harness];
  }
  return [];
}

/** What the usage footer needs from a session, stable while those stay. */
export function useUsageSession(session: Session | undefined) {
  const id = session?.id;
  const harness = session?.harness;
  const model = session?.model;
  const blocks = session?.blocks;
  const providerAccountId = session?.providerAccountId;
  return useMemo(() => {
    if (id === undefined || harness === undefined || blocks === undefined)
      return undefined;
    return {
      id,
      harness,
      model,
      authRequired: latestTurnNeedsHarnessLogin(blocks),
      providerAccountId:
        providerAccountId ??
        (blocks.some((block) => block.role === "user")
          ? DEFAULT_PROVIDER_ACCOUNT_ID
          : undefined),
    };
  }, [id, harness, model, blocks, providerAccountId]);
}

/**
 * The active session's provider: its model catalog, usage and the sign-in
 * dialog its last turn asks for. Requests already on screen at launch, or
 * shown once, do not open the dialog again.
 */
export function useActiveProvider(
  sessions: Session[],
  active: Session | undefined,
) {
  const [providerSignInRequest, setProviderSignInRequest] =
    useState<ProviderSignInRequest | null>(null);
  const [seenProviderSignInRequests] = useState(
    () =>
      new Set(
        sessions.flatMap((session) => {
          const request = providerSignInRequestOf(session);
          return request ? [request.key] : [];
        }),
      ),
  );

  /** Probe the active session's harness for its live model catalog whenever
   * the active harness changes. Catalogs load lazily (probing spawns a CLI
   * process) and the boot refresh runs before restored sessions land, so a
   * fresh session would otherwise show only the built-in fallback model
   * until the picker happened to be opened. Idempotent: refreshHarnessCatalogs
   * dedupes via hasLiveCatalog and its inflight map. */
  const activeHarness = active?.harness;
  useEffect(() => {
    if (!activeHarness || !isLiveHarness(activeHarness)) return;
    void refreshHarnessCatalogs([activeHarness]);
  }, [activeHarness]);

  const usageProviders = useMemo(
    () => usageProvidersFor(activeHarness),
    [activeHarness],
  );
  const usageSession = useUsageSession(active);
  const activeProviderSignInRequest = useMemo(
    () => providerSignInRequestOf(active),
    [active],
  );
  useEffect(() => {
    if (!activeProviderSignInRequest) return;
    if (seenProviderSignInRequests.has(activeProviderSignInRequest.key)) {
      return;
    }
    seenProviderSignInRequests.add(activeProviderSignInRequest.key);
    setProviderSignInRequest(activeProviderSignInRequest);
  }, [activeProviderSignInRequest, seenProviderSignInRequests]);
  useEffect(() => {
    if (
      providerSignInRequest &&
      active?.id !== providerSignInRequest.sessionId
    ) {
      setProviderSignInRequest(null);
    }
  }, [active?.id, providerSignInRequest]);
  return {
    usageProviders,
    usageSession,
    providerSignInRequest,
    setProviderSignInRequest,
  };
}
