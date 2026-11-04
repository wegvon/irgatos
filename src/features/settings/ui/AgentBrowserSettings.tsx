import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useId, useState } from "react";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import { Globe, Play, RefreshCw, Square } from "../../../shared/ui/icons";

/** See agent_browser_settings in src-tauri/src/browser_agent.rs. */
export type AgentBrowserSettingsState = {
  surface: "chrome" | "panel";
  chromeInstalled: boolean;
  chromeRunning: boolean;
};

const SURFACES = [
  {
    id: "chrome",
    label: "Irgatos Chrome",
    detail:
      "A separate Chrome window with its own profile. Google sign-in and passkeys work there, and only Irgatos can control it.",
  },
  {
    id: "panel",
    label: "Browser panel",
    detail:
      "The Browser beside the chat. Google does not allow signing in to its accounts there.",
  },
] as const;

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** Where agents' browser.* actions run, and Irgatos Chrome's window. */
export function AgentBrowserSettings() {
  const titleId = useId();
  const [state, setState] = useState<AgentBrowserSettingsState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(
    async (command: string, args?: Record<string, unknown>) => {
      setBusy(true);
      setError(null);
      try {
        const next = await invoke<AgentBrowserSettingsState | null>(command, args);
        if (next) setState(next);
      } catch (err: unknown) {
        setError(message(err));
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  useEffect(() => {
    void run("agent_browser_settings");
  }, [run]);

  const chrome = state?.surface === "chrome";

  return (
    <section
      aria-labelledby={titleId}
      className="space-y-3 rounded-xl border border-content/10 bg-content/3 p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 gap-3">
          <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-content/[0.05] ring-1 ring-inset ring-content/[0.06]">
            <Globe className="size-3.5" />
          </span>
          <div className="min-w-0">
            <h3 id={titleId} className="text-[13px] font-medium text-content">
              Agents' browser
            </h3>
            <p className="mt-0.5 text-[12px] text-content/55">
              Where agents open and use web pages for you.
            </p>
          </div>
        </div>
        <SecondaryButton
          aria-label="Check again"
          disabled={busy}
          onClick={() => void run("agent_browser_settings")}
        >
          <RefreshCw className="size-3.5" />
        </SecondaryButton>
      </div>

      <div role="radiogroup" aria-labelledby={titleId} className="space-y-2">
        {SURFACES.map((surface) => {
          const selected = state?.surface === surface.id;
          const unavailable =
            surface.id === "chrome" && state?.chromeInstalled === false;
          return (
            <button
              key={surface.id}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={busy || state === null || (unavailable && !selected)}
              onClick={() =>
                void run("agent_browser_set_surface", { surface: surface.id })
              }
              className={`flex w-full items-start gap-2.5 rounded-lg border px-3 py-2 text-left disabled:opacity-50 ${
                selected
                  ? "border-content/30 bg-content/[0.06]"
                  : "border-content/10 hover:bg-content/[0.04]"
              }`}
            >
              <span
                className={`mt-0.5 size-3.5 shrink-0 rounded-full border ${
                  selected
                    ? "border-[4px] border-content"
                    : "border-content/30"
                }`}
              />
              <span className="min-w-0">
                <span className="block text-[12px] font-medium text-content">
                  {surface.label}
                </span>
                <span className="block text-[12px] text-content/55">
                  {unavailable
                    ? "Google Chrome is not installed on this Mac."
                    : surface.detail}
                </span>
              </span>
            </button>
          );
        })}
      </div>

      {chrome ? (
        <div className="flex flex-wrap items-center gap-2 text-[12px] text-content/60">
          <SecondaryButton
            disabled={busy}
            onClick={() => void run("agent_browser_open_chrome")}
          >
            <Play className="size-3.5" />
            Open Irgatos Chrome
          </SecondaryButton>
          {state?.chromeRunning ? (
            <SecondaryButton
              disabled={busy}
              onClick={() => void run("agent_browser_close_chrome")}
            >
              <Square className="size-3.5" />
              Close it
            </SecondaryButton>
          ) : null}
          <span>
            Sign in to your accounts there once; the sign-ins stay for later.
          </span>
        </div>
      ) : null}

      {error ? (
        <p
          role="alert"
          className="whitespace-pre-line rounded-md border border-red-500/30 bg-red-500/10 p-2 text-xs text-red-400"
        >
          {error}
        </p>
      ) : null}
    </section>
  );
}
