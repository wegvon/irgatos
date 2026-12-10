import { listen } from "@tauri-apps/api/event";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  ARTIFACT_DELETED_EVENT,
  removeArtifactCard,
} from "../../features/artifacts/artifacts";
import { saveOpenIrgat } from "../../features/irgats/model/irgat";
import { type IrgatActivitySelection } from "../../features/irgats/model/irgatActivity";
import { type IrgatChangesRequest } from "../../features/irgats/ui/IrgatChangesView";
import { type IrgatOverviewTab } from "../../features/irgats/ui/IrgatOverview";
import {
  type Block,
  type Session,
} from "../../features/sessions/model/session";

type Options = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
};

/**
 * The covering Irgat view: which Irgat is open, its overview sidebar and what
 * that overview shows (a launched session, a document, an artifact, a turn's
 * activity).
 */
export function useIrgatViewState({ sessionsRef, setSessions }: Options) {
  const [irgatViewId, setIrgatViewId] = useState<string | null>(null);
  // A Irgat opens with its overview beside the chat until it is hidden, on
  // the Settings tab: who it is and what it may reach come first.
  const [irgatOverviewOpen, setIrgatOverviewOpen] = useState(true);
  const [irgatOverviewTab, setIrgatOverviewTab] =
    useState<IrgatOverviewTab>("settings");
  // The Irgat whose settings dialog is open; another Irgat's view closes it.
  // A document opened from the chat shows on the overview's Documents tab,
  // the same page the tab opens it on.
  const onOpenIrgatArtifact = useCallback((_sessionId: string, id: string) => {
    setIrgatActivity(null);
    setIrgatShownSession(null);
    setIrgatOverviewDocument(id);
    setIrgatOverviewTab((tab) => (tab === "all" ? tab : "documents"));
    setIrgatOverviewOpen(true);
  }, []);
  // What the overview's Changes tab was last asked to show.
  const [irgatChangesRequest, setIrgatChangesRequest] =
    useState<IrgatChangesRequest>({});
  useEffect(() => {
    const listening = listen<string>(
      ARTIFACT_DELETED_EVENT,
      ({ payload: id }) => {
        const previous = sessionsRef.current;
        const updated = previous.map((session) =>
          removeArtifactCard(session, id),
        );
        if (updated.some((session, index) => session !== previous[index])) {
          sessionsRef.current = updated;
          setSessions(updated);
        }
        setIrgatOverviewDocument((current) =>
          current === id ? null : current,
        );
      },
    );
    return () => {
      void listening.then((unlisten) => unlisten());
    };
  }, [sessionsRef, setSessions]);
  const [irgatActivity, setIrgatActivity] =
    useState<IrgatActivitySelection | null>(null);
  // A launched session or a document open over the overview's list. Hiding
  // the overview leaves them, so it opens on its list again.
  const [irgatShownSession, setIrgatShownSession] = useState<string | null>(
    null,
  );
  const [irgatOverviewDocument, setIrgatOverviewDocument] = useState<
    string | null
  >(null);
  const [irgatOverviewArtifact, setIrgatOverviewArtifact] = useState<
    string | null
  >(null);
  useEffect(() => {
    if (irgatOverviewOpen) return;
    setIrgatShownSession(null);
    setIrgatOverviewDocument(null);
    setIrgatOverviewArtifact(null);
  }, [irgatOverviewOpen]);
  // Whether the shown session, rather than the Irgat's chat, holds focus.
  const [irgatShownSessionFocused, setIrgatShownSessionFocused] =
    useState(false);
  const shownIrgatSessionId =
    irgatViewId && irgatOverviewOpen && irgatShownSession
      ? irgatShownSession
      : undefined;
  const shownIrgatSessionIdRef = useRef(shownIrgatSessionId);
  shownIrgatSessionIdRef.current = shownIrgatSessionId;
  const onShowIrgatActivity = useCallback(
    (sessionId: string, turnId: string, blocks: Block[]) => {
      setIrgatOverviewOpen(false);
      setIrgatActivity((previous) =>
        previous?.sessionId === sessionId && previous.turnId === turnId
          ? null
          : { sessionId, turnId, blocks },
      );
    },
    [],
  );
  const irgatViewIdRef = useRef(irgatViewId);
  irgatViewIdRef.current = irgatViewId;
  const irgatViewRequest = useRef(0);
  const closeIrgatView = useCallback(() => {
    irgatViewRequest.current += 1;
    irgatViewIdRef.current = null;
    saveOpenIrgat(undefined);
    setIrgatViewId(null);
    setIrgatActivity(null);
  }, []);

  return {
    irgatViewId,
    setIrgatViewId,
    irgatOverviewOpen,
    setIrgatOverviewOpen,
    irgatOverviewTab,
    setIrgatOverviewTab,
    onOpenIrgatArtifact,
    irgatChangesRequest,
    setIrgatChangesRequest,
    irgatActivity,
    setIrgatActivity,
    irgatShownSession,
    setIrgatShownSession,
    irgatOverviewDocument,
    setIrgatOverviewDocument,
    irgatOverviewArtifact,
    setIrgatOverviewArtifact,
    irgatShownSessionFocused,
    setIrgatShownSessionFocused,
    shownIrgatSessionId,
    shownIrgatSessionIdRef,
    onShowIrgatActivity,
    irgatViewIdRef,
    irgatViewRequest,
    closeIrgatView,
  };
}
