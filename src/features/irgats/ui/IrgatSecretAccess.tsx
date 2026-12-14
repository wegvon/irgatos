import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { listSecrets } from "../../secrets/model/secrets";
import {
  findIrgat,
  subscribeIrgats,
  updateIrgat,
  type Irgat,
  type IrgatSecretAccess as SecretAccess,
} from "../model/irgat";
import { irgatToolsAllowed } from "../model/irgatScope";
import { SwitchRow } from "./irgatPanelParts";

type Mode = "default" | "all" | "selected" | "none";

const MODES: { mode: Mode; label: string; description: string }[] = [
  {
    mode: "default",
    label: "Same as server tools",
    description: "The whole Vault with Server and account tools on; otherwise only what was saved in its own chats.",
  },
  { mode: "all", label: "Whole Vault", description: "Every secret saved in the Vault." },
  {
    mode: "selected",
    label: "Selected secrets",
    description: "Only the secrets you tick below, without the server and account tools.",
  },
  { mode: "none", label: "No Vault secrets", description: "Only what was saved in its own chats." },
];

function modeOf(access: SecretAccess | undefined): Mode {
  if (access === undefined) return "default";
  return Array.isArray(access) ? "selected" : access;
}

/** The access a choice stores; unset for the default. */
export function secretAccessFor(mode: Mode, names: string[] = []): SecretAccess | undefined {
  return mode === "default" ? undefined : mode === "selected" ? names : mode;
}

function saveAccess(irgatId: string, access: SecretAccess | undefined) {
  updateIrgat(irgatId, ({ secretAccess: _, ...irgat }) =>
    access === undefined ? irgat : { ...irgat, secretAccess: access },
  );
}

/**
 * Which Vault secrets an Irgat may use, and whether it may fill the user's
 * 1Password logins, so a project Irgat (Infra, Serverhop) can get the one
 * key it needs without every server tool. Enforced in `secrets/agent.rs`
 * (`allows_secret` / `allows_one_password`).
 */
export function IrgatSecretAccess({ irgatId }: { irgatId: string }) {
  const stored = useSyncExternalStore(subscribeIrgats, () => {
    const irgat = findIrgat(irgatId);
    return JSON.stringify({
      access: irgat?.secretAccess ?? null,
      onePassword: irgat ? (irgat.allowOnePassword ?? irgatToolsAllowed(irgat)) : false,
    });
  });
  const { access, onePassword } = JSON.parse(stored) as {
    access: SecretAccess | null;
    onePassword: boolean;
  };
  const mode = modeOf(access ?? undefined);
  const chosen = Array.isArray(access) ? access : [];
  // The last ticked names, so selected -> all -> selected gets them back.
  const lastChosen = useRef<string[]>(chosen);
  if (Array.isArray(access)) lastChosen.current = access;
  const [names, setNames] = useState<string[] | null>(null);

  useEffect(() => {
    if (mode !== "selected") return;
    let live = true;
    listSecrets()
      .then((found) => {
        if (!live) return;
        const vault = (Array.isArray(found) ? found : []).filter((meta) => !meta.sessionId);
        setNames([...new Set(vault.map((meta) => meta.name))].sort());
      })
      .catch(() => live && setNames([]));
    return () => {
      live = false;
    };
  }, [mode]);

  const ticked = (name: string) => chosen.some((item) => item.toLowerCase() === name.toLowerCase());
  const toggle = (name: string, on: boolean) => {
    const kept = chosen.filter((item) => item.toLowerCase() !== name.toLowerCase());
    saveAccess(irgatId, on ? [...kept, name] : kept);
  };
  // A secret ticked earlier and gone from the Vault since stays listed to untick.
  const missing = chosen.filter((name) => !(names ?? []).some((n) => n.toLowerCase() === name.toLowerCase()));

  return (
    <div className="flex flex-col divide-y divide-stroke" data-irgat-secret-access>
      <div role="radiogroup" aria-label="Vault access" className="flex flex-col divide-y divide-stroke">
        {MODES.map((entry) => (
          <button
            key={entry.mode}
            type="button"
            role="radio"
            aria-checked={mode === entry.mode}
            onClick={() =>
              mode !== entry.mode &&
              saveAccess(irgatId, secretAccessFor(entry.mode, lastChosen.current))
            }
            className="flex min-h-12 items-start gap-3 px-3 py-2 text-left hover:bg-content/5"
          >
            <span
              aria-hidden
              className={`mt-1 grid size-3.5 shrink-0 place-items-center rounded-full border ${
                mode === entry.mode ? "border-accent" : "border-content/25"
              }`}
            >
              {mode === entry.mode ? <span className="size-2 rounded-full bg-accent" /> : null}
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="text-[13px] leading-5 text-content/90">{entry.label}</span>
              <span className="text-[12px] leading-5 text-content/40">{entry.description}</span>
            </span>
          </button>
        ))}
      </div>
      {mode === "selected" ? (
        names === null ? (
          <p className="px-3 py-2 text-[12px] leading-5 text-content/40">Reading the Vault…</p>
        ) : names.length === 0 && missing.length === 0 ? (
          <p className="px-3 py-2 text-[12px] leading-5 text-content/40">
            No secrets saved in the Vault yet.
          </p>
        ) : (
          [...names, ...missing].map((name) => (
            <SwitchRow
              key={name}
              label={name}
              description={missing.includes(name) ? "Not in the Vault now. Untick it to take it off." : "May use it in secrets.http and secrets.run."}
              on={ticked(name)}
              onChange={(on) => toggle(name, on)}
            />
          ))
        )
      ) : null}
      <SwitchRow
        label="1Password logins"
        description="Fill your 1Password logins on sign-in pages; 1Password still asks you each time."
        on={onePassword}
        onChange={(on) =>
          updateIrgat(irgatId, (irgat: Irgat) => ({ ...irgat, allowOnePassword: on }))
        }
      />
    </div>
  );
}
