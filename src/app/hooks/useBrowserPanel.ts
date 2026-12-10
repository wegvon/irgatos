import { useCallback, useEffect, useState } from "react";
import { handleBrowserAgentRequest } from "../../features/browser/model/browserAgent";
import {
  currentBrowserTabs,
  subscribeBrowserTabs,
} from "../../features/browser/model/browserTabs";
import { noteBrowserAgentActing } from "../../features/browser/model/browserTakeover";
import { OPEN_BROWSER_URL_EVENT } from "../../features/source-control/model/worktreeEnv";
import {
  browserAction,
  listenBrowserAgentActing,
  listenBrowserAgentRequests,
  replyBrowserAgent,
  setBrowserAgentHold,
  setBrowserAgentView,
} from "../../platform/tauri/browser";

export function useBrowserPanel() {
  // Mounted on first open so the page survives hiding the panel.
  const [browserMounted, setBrowserMounted] = useState(false);
  const [browserHost] = useState(() => {
    const host = document.createElement("div");
    host.className = "contents";
    return host;
  });
  const [browserOpen, setBrowserOpen] = useState(false);
  const onToggleBrowser = useCallback(() => {
    setBrowserMounted(true);
    setBrowserOpen((open) => !open);
  }, []);
  const [browserRequest, setBrowserRequest] = useState<{
    url: string;
    token: number;
  }>();
  useEffect(() => {
    const onOpenUrl = (event: Event) => {
      const url = (event as CustomEvent<unknown>).detail;
      if (typeof url !== "string" || !url) return;
      setBrowserMounted(true);
      setBrowserOpen(true);
      setBrowserRequest((previous) => ({
        url,
        token: (previous?.token ?? 0) + 1,
      }));
    };
    window.addEventListener(OPEN_BROWSER_URL_EVENT, onOpenUrl);
    return () => window.removeEventListener(OPEN_BROWSER_URL_EVENT, onOpenUrl);
  }, []);
  // Agents' browser.* actions that the Browser panel owns arrive here; page
  // work runs natively on the active tab, which Rust learns from the tabs.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const host = {
      show: () => {
        setBrowserMounted(true);
        setBrowserOpen(true);
      },
      openUrl: (url: string) =>
        window.dispatchEvent(
          new CustomEvent<string>(OPEN_BROWSER_URL_EVENT, { detail: url }),
        ),
      navigate: (tabId: string, url: string) =>
        browserAction(tabId, { navigate: url }),
    };
    void listenBrowserAgentRequests((request) => {
      void handleBrowserAgentRequest(request.action, request.input, host).then(
        (result) => replyBrowserAgent(request.id, { result }),
        (reason: unknown) =>
          replyBrowserAgent(request.id, {
            error: reason instanceof Error ? reason.message : String(reason),
          }),
      );
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    });
    // A reload starts with the Browser handed back, so the bar and the
    // native hold always agree.
    void setBrowserAgentHold(false).catch(() => undefined);
    let unlistenActing: (() => void) | undefined;
    void listenBrowserAgentActing((notice) =>
      noteBrowserAgentActing(notice.sessionId, notice.action),
    ).then((stop) => {
      if (disposed) stop();
      else unlistenActing = stop;
    });
    let agentView = "";
    const syncView = () => {
      const { activeId } = currentBrowserTabs();
      if (!activeId || activeId === agentView) return;
      agentView = activeId;
      void setBrowserAgentView(activeId).catch(() => undefined);
    };
    syncView();
    const stopTabs = subscribeBrowserTabs(syncView);
    return () => {
      disposed = true;
      unlisten?.();
      unlistenActing?.();
      stopTabs();
    };
  }, []);

  return {
    browserMounted,
    browserHost,
    browserOpen,
    setBrowserOpen,
    onToggleBrowser,
    browserRequest,
  };
}
