import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { LAYER } from "../../../shared/lib/layers";
import { DEFAULT_DEPLOY_CONFIG, loadDeployConfig, saveDeployConfig, type DeployConfig } from "../model/deployConfig";

const FIELDS: { key: "prodCommand" | "stagingCommand" | "statusCommand"; label: string; placeholder: string }[] = [
  { key: "prodCommand", label: "Production command", placeholder: "vercel --prod" },
  { key: "stagingCommand", label: "Staging command (optional)", placeholder: "vercel" },
  { key: "statusCommand", label: "Status check (optional, read-only)", placeholder: "curl -fsS https://example.com/health" },
];

/** Edits a Mac project's deploy commands and auto-sync switch. Remote agents
 * can only ask for these by name; they never send a command. */
export function ProjectDeployDialog({ localPath, onClose }: { localPath: string; onClose: () => void }) {
  const [config, setConfig] = useState<DeployConfig>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    loadDeployConfig(localPath).then(
      (loaded) => alive && setConfig(loaded),
      (reason: unknown) => {
        if (!alive) return;
        setConfig(DEFAULT_DEPLOY_CONFIG);
        setError(String(reason));
      },
    );
    return () => {
      alive = false;
    };
  }, [localPath]);

  const save = () => {
    if (!config) return;
    setSaving(true);
    saveDeployConfig(localPath, config).then(onClose, (reason: unknown) => {
      setSaving(false);
      setError(String(reason));
    });
  };

  return createPortal(
    <div className="fixed inset-0" style={{ zIndex: LAYER.dialog }}>
      <div className="absolute inset-0 z-0 bg-black/30" onMouseDown={onClose} />
      <form
        role="dialog"
        aria-modal="true"
        aria-label="Deploy and sync settings"
        onMouseDown={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
        className="absolute z-[1] left-1/2 top-[14%] flex w-[min(520px,calc(100vw-24px))] -translate-x-1/2 flex-col gap-3 rounded-lg border border-content/10 bg-background-base dark:bg-content/5 p-4 shadow-xl backdrop-blur-xl"
      >
        <div className="flex flex-col gap-1">
          <h2 className="text-[13px] font-medium leading-tight text-content">Deploy &amp; Sync</h2>
          <p className="break-all font-mono text-[11px] text-content/50">{localPath}</p>
          <p className="text-[12px] leading-snug text-content/55">
            Commands run on this Mac with your login shell, only after you click Deploy on Mac.
            Remote agents can ask for a target by name, never send a command.
          </p>
        </div>
        <label className="flex items-start gap-2 text-[12px] text-content/80">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={config?.autoSync ?? false}
            disabled={!config}
            onChange={(event) => setConfig((current) => current && { ...current, autoSync: event.target.checked })}
          />
          <span>
            Auto-sync with remote machines (fast-forward only; never touches uncommitted or diverged work)
          </span>
        </label>
        {FIELDS.map((field) => (
          <label key={field.key} className="flex flex-col gap-1 text-[12px] text-content/75">
            {field.label}
            <input
              className="h-7 rounded-md border border-content/10 bg-content/3 px-2 font-mono text-[11.5px] text-content outline-none focus:border-content/25"
              placeholder={field.placeholder}
              value={config?.[field.key] ?? ""}
              disabled={!config}
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              autoComplete="off"
              onChange={(event) =>
                setConfig((current) => current && { ...current, [field.key]: event.target.value })
              }
            />
          </label>
        ))}
        {error ? (
          <p role="alert" className="text-[12px] text-red-400/90">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md px-3 py-1.5 text-[12px] text-content/70 hover:bg-content/8 hover:text-content"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!config || saving}
            className="rounded-md bg-selection px-3 py-1.5 text-[12px] font-medium hover:bg-selection-hover disabled:opacity-40"
          >
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
