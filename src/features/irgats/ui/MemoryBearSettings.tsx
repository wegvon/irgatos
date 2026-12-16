import { useEffect, useRef, useState } from "react";
import { Loader } from "../../../shared/ui/icons";
import {
  loadMemoryBearSettings,
  MEMORY_BEAR_STRATEGIES,
  saveMemoryBearSettings,
  testMemoryBear,
  type MemoryBearSettings as Settings,
  type MemoryBearStrategy,
  type MemoryBearTestResult,
} from "../model/memoryBear";
import { MemoryBearIrgats } from "./MemoryBearIrgats";
import { SwitchRow } from "./irgatPanelParts";

const input =
  "w-full rounded-lg border border-content/15 bg-content/3 px-3 py-2 text-[13px] outline-none focus:border-content/35";
const button =
  "rounded-lg bg-selection px-3 py-2 text-[13px] font-medium hover:bg-selection-hover disabled:opacity-40";

const STRATEGY_HINT: Record<MemoryBearStrategy, string> = {
  express: "Fastest, shallow",
  quick: "Fast, good for every turn",
  normal: "Balanced",
  deep: "Thorough, slow",
};

/**
 * Settings › Connections › MemoryBear: the long-term memory server every
 * Irgat recalls from before a turn and writes finished turns into.
 */
export function MemoryBearSettings() {
  const [settings, setSettings] = useState<Settings>();
  const [endpoint, setEndpoint] = useState("");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState("");
  const [test, setTest] = useState<MemoryBearTestResult>();
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    loadMemoryBearSettings()
      .then((loaded) => {
        if (!alive.current || !loaded) return;
        setSettings(loaded);
        setEndpoint(loaded.endpoint);
      })
      .catch((reason) => alive.current && setError(String(reason)));
    return () => {
      alive.current = false;
    };
  }, []);

  const save = async (
    patch: Partial<Omit<Settings, "hasKey">>,
    nextKey?: string,
  ) => {
    if (!settings || busy) return;
    setBusy(true);
    setError("");
    setTest(undefined);
    try {
      const saved = await saveMemoryBearSettings({
        enabled: settings.enabled,
        endpoint: endpoint.trim(),
        autoRecall: settings.autoRecall,
        autoIngest: settings.autoIngest,
        recallStrategy: settings.recallStrategy,
        enableRerank: settings.enableRerank,
        ...patch,
        ...(nextKey !== undefined ? { key: nextKey } : {}),
      });
      if (!alive.current) return;
      setSettings(saved);
      setEndpoint(saved.endpoint);
      if (nextKey !== undefined) setKey("");
      if (patch.enabled && !saved.enabled)
        setError("Add the endpoint and an API key to turn MemoryBear on.");
    } catch (reason) {
      if (alive.current) setError(String(reason));
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const runTest = async () => {
    setTesting(true);
    setError("");
    setTest(undefined);
    try {
      const result = await testMemoryBear();
      if (alive.current) setTest(result);
    } catch (reason) {
      if (alive.current) setError(String(reason));
    } finally {
      if (alive.current) setTesting(false);
    }
  };

  if (!settings)
    return (
      <div data-setting-id="memory-bear" className="text-[12px] text-content/45">
        {error || "Loading MemoryBear…"}
      </div>
    );

  const endpointChanged = endpoint.trim() !== settings.endpoint;
  return (
    <div data-setting-id="memory-bear" className="flex flex-col gap-4">
      <div className="min-w-0">
        <h2 className="text-[13px] font-semibold text-content">MemoryBear</h2>
        <p className="mt-1 text-[12px] leading-relaxed text-content/45">
          Long-term memory for your Irgats on your own server. Before each
          reply an Irgat recalls what it and the team learned before; after
          it, the conversation is remembered. Secrets are removed before
          anything is sent.
        </p>
      </div>
      <div className="overflow-hidden rounded-xl border border-stroke">
        <SwitchRow
          label="Use MemoryBear"
          description="Irgats recall from and write to your MemoryBear server."
          on={settings.enabled}
          disabled={busy}
          onChange={(on) => void save({ enabled: on })}
        />
      </div>
      <form
        className="flex flex-col gap-3 text-[12px] text-content/60"
        onSubmit={(event) => {
          event.preventDefault();
          void save({}, key.trim() ? key : undefined);
        }}
      >
        <label>
          Endpoint
          <input
            className={`${input} mt-1`}
            value={endpoint}
            disabled={busy}
            placeholder="http://<tailscale-ip>:8002 or https://memory.turel.se"
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => {
              setEndpoint(event.target.value);
              setTest(undefined);
            }}
          />
        </label>
        <label>
          <span className="flex items-center gap-2">
            API key
            {settings.hasKey ? (
              <span className="text-emerald-500">Saved</span>
            ) : null}
          </span>
          <span className="mt-1 flex items-center gap-2">
            <input
              type="password"
              autoComplete="off"
              className={input}
              value={key}
              disabled={busy}
              placeholder={settings.hasKey ? "Enter a new key to replace it" : "MemoryBear API key"}
              onChange={(event) => {
                setKey(event.target.value);
                setTest(undefined);
              }}
            />
            {settings.hasKey ? (
              <button
                type="button"
                className="shrink-0 rounded-lg px-3 py-2 text-[13px] text-content/70 hover:bg-content/8 disabled:opacity-40"
                disabled={busy}
                onClick={() => void save({ enabled: false }, "")}
              >
                Clear
              </button>
            ) : null}
          </span>
        </label>
        <div className="flex items-center gap-2">
          <button
            className={button}
            disabled={busy || (!endpointChanged && !key.trim())}
          >
            Save
          </button>
          <button
            type="button"
            className={`${button} flex items-center gap-2`}
            // The test runs on the saved settings; save edits first.
            disabled={
              testing ||
              busy ||
              endpointChanged ||
              !!key.trim() ||
              !settings.endpoint ||
              !settings.hasKey
            }
            title={
              endpointChanged || key.trim()
                ? "Save your changes to test them"
                : undefined
            }
            onClick={() => void runTest()}
          >
            {testing ? <Loader className="size-4 animate-spin" /> : null}
            Test connection
          </button>
        </div>
      </form>
      <div className="divide-y divide-stroke overflow-hidden rounded-xl border border-stroke">
        <SwitchRow
          label="Recall before each reply"
          description="Adds what MemoryBear remembers to the Irgat's turn; waits at most 3 seconds."
          on={settings.autoRecall}
          disabled={busy}
          onChange={(on) => void save({ autoRecall: on })}
        />
        <SwitchRow
          label="Remember conversations"
          description="Writes each finished reply and habit report to MemoryBear in the background."
          on={settings.autoIngest}
          disabled={busy}
          onChange={(on) => void save({ autoIngest: on })}
        />
        <div className="flex items-center gap-3 px-3 py-2">
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="text-[13px] leading-5 text-content/90">
              Recall strategy
            </span>
            <span className="line-clamp-1 text-[12px] leading-5 text-content/40">
              {STRATEGY_HINT[settings.recallStrategy]}
            </span>
          </span>
          <select
            aria-label="Recall strategy"
            className="rounded-lg border border-content/15 bg-content/3 px-2 py-1 text-[13px] outline-none"
            value={settings.recallStrategy}
            disabled={busy}
            onChange={(event) =>
              void save({
                recallStrategy: event.target.value as MemoryBearStrategy,
              })
            }
          >
            {MEMORY_BEAR_STRATEGIES.map((strategy) => (
              <option key={strategy} value={strategy}>
                {strategy}
              </option>
            ))}
          </select>
        </div>
        <SwitchRow
          label="Rerank results"
          description="Sorts recalled memories by relevance on the server; a little slower."
          on={settings.enableRerank}
          disabled={busy}
          onChange={(on) => void save({ enableRerank: on })}
        />
      </div>
      <MemoryBearIrgats />
      {test ? (
        <p
          role="status"
          className={`text-[13px] ${test.ok ? "text-emerald-500" : "text-red-400"}`}
        >
          {test.ok
            ? `Connected in ${test.latencyMs} ms.`
            : `Could not connect: ${test.status}`}
        </p>
      ) : null}
      {error ? (
        <p
          role="alert"
          className="whitespace-pre-wrap break-words rounded-lg bg-red-500/5 p-3 text-[12px] leading-relaxed text-red-400"
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}
