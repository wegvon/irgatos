import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";

/** Placeholder rect in CSS pixels; the native side scales it by UI zoom. */
export type BrowserBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
  viewportWidth: number;
};

export type BrowserEventKind =
  | "loading"
  | "loaded"
  // Loading ended, also for a cancelled or failed navigation; url is empty.
  | "stopped"
  // The page changed its own address, e.g. with history.pushState.
  | "url"
  | "title"
  | "popup"
  | "blocked"
  // A download: url is the file's path once it starts and when it ends.
  | "download"
  | "downloaded"
  | "download-failed"
  // The system refused the page's certificate; url is the server's host:port.
  | "cert-error";

export type BrowserEvent = { id: string; kind: BrowserEventKind; url: string };

export type BrowserAction =
  "back" | "forward" | "reload" | "focus" | { navigate: string };

export type ChromeProfile = { id: string; name: string };

export type BrowserBookmark = { name: string; url: string };

export type BrowserHistoryEntry = {
  title: string;
  url: string;
  lastVisited: number | null;
};

/** Cookie values never cross IPC; only the import outcome and safe library data do. */
export type ChromeImportResult = {
  importedCookies: number;
  skippedCookies: number;
  bookmarks: BrowserBookmark[];
  history: BrowserHistoryEntry[];
};

export function boundsOf(element: Element): BrowserBounds | null {
  const rect = element.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) return null;
  return {
    x: Math.max(0, rect.left),
    y: Math.max(0, rect.top),
    width: rect.width,
    height: rect.height,
    viewportWidth: window.innerWidth,
  };
}

let lastSeq = 0;

/**
 * Orders placement updates so the native side drops one that arrives after
 * a newer one. It grows with every call and starts from the clock, so it
 * also grows across reloads of the app's page.
 */
function nextSeq() {
  const now = Math.floor((performance.timeOrigin + performance.now()) * 1000);
  lastSeq = Math.max(lastSeq + 1, now);
  return lastSeq;
}

export function openBrowser(id: string, url: string, bounds: BrowserBounds) {
  return invoke<void>("browser_open", { id, url, bounds, seq: nextSeq() });
}

/** Prepares the isolated browser store without showing or navigating a page. */
export function prepareBrowser(id: string, bounds: BrowserBounds) {
  return invoke<void>("browser_prepare", { id, bounds });
}

export type OnePasswordChoice = { id: string; title: string; vault: string };

/** What the panel's 1Password button did, or the logins to pick from. */
export type OnePasswordFill = {
  choices?: OnePasswordChoice[];
  filled?: string[];
  submitted?: boolean;
  onePassword?: { item: string; vault: string; hasOneTimeCode: boolean };
};

/**
 * Fills the user's 1Password login for the page they are on, after a direct
 * user action. The values go from 1Password into the page natively.
 */
export function fillFromOnePassword(item?: string) {
  return invoke<OnePasswordFill>("browser_fill_one_password", { item });
}

export function listChromeProfiles() {
  return invoke<ChromeProfile[]>("browser_chrome_profiles");
}

/**
 * Reads a selected local Chrome profile after a direct user action.
 * Cookie values remain native and are written only to the browser's own store.
 */
export function importChromeProfile(id: string, profileId: string) {
  return invoke<ChromeImportResult>("browser_import_chrome_profile", {
    id,
    profileId,
  });
}

/** `null` hides the view without unloading its page. */
export function setBrowserBounds(id: string, bounds: BrowserBounds | null) {
  return invoke<void>("browser_set_bounds", { id, bounds, seq: nextSeq() });
}

export function browserAction(id: string, action: BrowserAction) {
  return invoke<void>("browser_action", { id, action });
}

/** Trusts one server's self-signed certificate; returns its host:port key. */
export function trustCert(originOrUrl: string) {
  return invoke<string>("browser_trust_cert", { originOrUrl });
}

export function untrustCert(originOrUrl: string) {
  return invoke<void>("browser_untrust_cert", { originOrUrl });
}

/** The trusted host:port keys, sorted. */
export function trustedCerts() {
  return invoke<string[]>("browser_trusted_certs");
}

export function closeBrowser(id: string) {
  return invoke<void>("browser_close", { id });
}

/** The page's icon as a `data:` URL, or null when it has none. */
export function browserFavicon(id: string) {
  return invoke<string | null>("browser_favicon", { id });
}

/** Events from this window's browser views only; `id` says which tab. */
export function listenBrowserEvents(
  handler: (event: BrowserEvent) => void,
): Promise<() => void> {
  return getCurrentWebviewWindow().listen<BrowserEvent>(
    "inline-browser",
    (event) => handler(event.payload),
  );
}

/** A `browser.*` app action the browser panel answers for an agent. */
export type BrowserAgentRequest = {
  id: string;
  action: string;
  input: Record<string, unknown>;
};

export function listenBrowserAgentRequests(
  handler: (request: BrowserAgentRequest) => void,
): Promise<() => void> {
  return getCurrentWebviewWindow().listen<BrowserAgentRequest>(
    "browser-agent-request",
    (event) => handler(event.payload),
  );
}

export function replyBrowserAgent(
  id: string,
  outcome: { result: unknown } | { error: string },
) {
  return invoke<void>("browser_agent_reply", {
    id,
    result: "result" in outcome ? (outcome.result ?? null) : null,
    error: "error" in outcome ? outcome.error : null,
  });
}

/** An agent's `browser.*` action on this window's Browser, as it starts. */
export type BrowserAgentActing = { sessionId: string; action: string };

export function listenBrowserAgentActing(
  handler: (notice: BrowserAgentActing) => void,
): Promise<() => void> {
  return getCurrentWebviewWindow().listen<BrowserAgentActing>(
    "browser-agent-acting",
    (event) => handler(event.payload),
  );
}

/** The user takes this window's Browser over from agents, or hands it back. */
export function setBrowserAgentHold(held: boolean) {
  return invoke<void>("browser_set_agent_hold", { heldNow: held });
}

/** Which native view agents act on, e.g. the active tab's. */
export function setBrowserAgentView(id: string) {
  return invoke<void>("browser_set_agent_view", { id });
}

/** The start of the active page's readable text. */
export function browserPageExcerpt(maxChars: number) {
  return invoke<{
    url: string;
    title: string;
    text: string;
    totalChars: number;
  }>("browser_page_excerpt", { maxChars });
}
