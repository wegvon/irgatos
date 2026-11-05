import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useId, useState } from "react";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import { RefreshCw, Wrench } from "../../../shared/ui/icons";
import {
  loadMacTools,
  type MacTool,
  type MacToolsStatus,
} from "../../macTools/model/macTools";

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

function badge(tool: MacTool): { text: string; tone: string } {
  if (!tool.installed) return { text: "Not installed", tone: "text-content/40" };
  if (tool.ready === true) return { text: "Ready", tone: "text-emerald-500" };
  if (tool.ready === false) return { text: "Needs sign-in", tone: "text-amber-500" };
  return { text: "Installed", tone: "text-content/60" };
}

/**
 * The user's command-line tools agents may read with, whether each is
 * signed in, and the gitleaks check on agents' commits.
 */
export function MacToolsSettings() {
  const titleId = useId();
  const [state, setState] = useState<MacToolsStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async (check: boolean) => {
    setBusy(true);
    setError(null);
    try {
      setState(await loadMacTools(check));
    } catch (err: unknown) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void refresh(false);
  }, [refresh]);

  const setGuard = async (enabled: boolean) => {
    setError(null);
    try {
      const commitGuard = await invoke<MacToolsStatus["commitGuard"]>("commit_guard_set", {
        enabled,
      });
      setState((current) => (current ? { ...current, commitGuard } : current));
    } catch (err: unknown) {
      setError(message(err));
    }
  };

  const guard = state?.commitGuard;

  return (
    <section
      aria-labelledby={titleId}
      className="space-y-3 rounded-xl border border-content/10 bg-content/3 p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 gap-3">
          <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-content/[0.05] ring-1 ring-inset ring-content/[0.06]">
            <Wrench className="size-3.5" />
          </span>
          <div className="min-w-0">
            <h3 id={titleId} className="text-[13px] font-medium text-content">
              Mac tools
            </h3>
            <p className="mt-0.5 text-[12px] text-content/55">
              Tools on this Mac that agents can read with. They only look: anything that
              changes, deploys or pays waits for your yes in the chat.
            </p>
          </div>
        </div>
        <SecondaryButton disabled={busy} onClick={() => void refresh(true)}>
          <RefreshCw className="size-3.5" />
          {busy ? "Checking…" : "Check sign-ins"}
        </SecondaryButton>
      </div>

      <ul className="divide-y divide-content/[0.06] rounded-lg border border-content/10">
        {(state?.tools ?? []).map((tool) => {
          const shown = badge(tool);
          return (
            <li key={tool.id} className="flex items-start justify-between gap-3 px-3 py-2">
              <span className="min-w-0">
                <span className="block text-[12px] font-medium text-content">
                  {tool.label}
                </span>
                <span className="block text-[12px] text-content/55">{tool.what}</span>
                {tool.ready === false && tool.detail ? (
                  <span className="mt-0.5 block break-words text-[11px] text-amber-500/90">
                    {tool.detail}
                  </span>
                ) : null}
              </span>
              <span className={`shrink-0 text-[11px] font-medium ${shown.tone}`}>
                {shown.text}
              </span>
            </li>
          );
        })}
        {state === null && !error ? (
          <li className="px-3 py-2 text-[12px] text-content/45">Looking…</li>
        ) : null}
      </ul>

      <label className="flex items-start gap-2.5 text-[12px]">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={guard?.enabled ?? true}
          disabled={!guard?.gitleaksInstalled}
          onChange={(event) => void setGuard(event.currentTarget.checked)}
        />
        <span>
          <span className="block font-medium text-content">
            Check agents' commits for passwords and keys
          </span>
          <span className="block text-content/55">
            {guard?.gitleaksInstalled === false
              ? "Needs gitleaks (brew install gitleaks)."
              : "gitleaks looks at what an agent is about to commit and stops it if a secret is in there. Your repositories' own hooks still run. Applies to agents started from now on."}
          </span>
        </span>
      </label>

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
