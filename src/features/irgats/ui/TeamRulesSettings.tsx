import { useId, useState, useSyncExternalStore } from "react";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import { CheckList, Plus, Trash2, X } from "../../../shared/ui/icons";
import { memoryLines } from "../model/irgatMemory";
import {
  loadTeamMemory,
  saveTeamMemory,
  subscribeTeamMemory,
} from "../model/teamMemory";
import {
  addTeamRule,
  loadTeamRules,
  removeTeamRule,
  saveNewIrgatDefaults,
  saveSharedPreapproved,
  subscribeTeamRules,
  updateTeamRule,
  type NewIrgatDefaults,
} from "../model/teamRules";

/**
 * Company-wide rules, shared pre-approved commands, and defaults for new
 * Irgats — managed once in Settings → Irgats instead of per Irgat.
 */
export function TeamRulesSettings() {
  const titleId = useId();
  const config = useSyncExternalStore(
    subscribeTeamRules,
    loadTeamRules,
    loadTeamRules,
  );
  const teamMemory = useSyncExternalStore(
    subscribeTeamMemory,
    loadTeamMemory,
    () => "",
  );
  const teamFacts = memoryLines(teamMemory).filter((fact) => !fact.struck);

  const [draftRule, setDraftRule] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const [draftCommand, setDraftCommand] = useState("");

  const handleAddRule = () => {
    const trimmed = draftRule.trim();
    if (!trimmed) return;
    addTeamRule(trimmed);
    setDraftRule("");
  };

  const handleSaveEdit = (id: string) => {
    const trimmed = editingText.trim();
    if (!trimmed) {
      removeTeamRule(id);
    } else {
      updateTeamRule(id, { text: trimmed });
    }
    setEditingId(null);
    setEditingText("");
  };

  const handleAddCommand = () => {
    const trimmed = draftCommand.trim();
    if (!trimmed) return;
    saveSharedPreapproved([...config.preapproved, trimmed]);
    setDraftCommand("");
  };

  const handleRemoveCommand = (entry: string) => {
    saveSharedPreapproved(config.preapproved.filter((item) => item !== entry));
  };

  const updateDefault = (patch: Partial<NewIrgatDefaults>) => {
    saveNewIrgatDefaults({ ...config.newIrgatDefaults, ...patch });
  };

  const promoteMemoryFact = (index: number, text: string) => {
    addTeamRule(text);
    const lines = teamMemory.split("\n");
    const target = lines[index];
    saveTeamMemory(lines.filter((line) => line !== target).join("\n"));
  };

  const forgetMemoryFact = (index: number) => {
    const lines = teamMemory.split("\n");
    const target = lines[index];
    saveTeamMemory(lines.filter((line) => line !== target).join("\n"));
  };

  const defaults = config.newIrgatDefaults;

  return (
    <section
      aria-labelledby={titleId}
      className="space-y-5 rounded-xl border border-content/10 bg-content/3 p-4"
    >
      <div className="flex min-w-0 gap-3">
        <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-content/[0.05] ring-1 ring-inset ring-content/[0.06]">
          <CheckList className="size-3.5" />
        </span>
        <div className="min-w-0">
          <h3 id={titleId} className="text-[13px] font-medium text-content">
            Shared Irgat rules &amp; defaults
          </h3>
          <p className="mt-0.5 text-[12px] text-content/55">
            Rules, pre-approved commands, and defaults that apply to every Irgat
            — existing and newly created — without configuring each one by hand.
          </p>
        </div>
      </div>

      {/* 1. Standing rules for every Irgat */}
      <div className="space-y-2.5 border-t border-content/8 pt-4">
        <div>
          <h4 className="text-[12px] font-medium text-content">
            Standing rules for all Irgats
          </h4>
          <p className="mt-0.5 text-[11px] text-content/50">
            Loaded into every Irgat automatically on its next turn (for example,
            how files must be uploaded and shared).
          </p>
        </div>

        <div className="flex gap-2">
          <input
            type="text"
            value={draftRule}
            onChange={(e) => setDraftRule(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                handleAddRule();
              }
            }}
            placeholder="e.g. Always upload files with irgat-share and return the HTTPS link"
            className="min-w-0 flex-1 rounded-lg border border-content/12 bg-surface px-3 py-1.5 text-[12px] text-content placeholder:text-content/35 focus:border-content/30 focus:outline-none"
          />
          <SecondaryButton
            type="button"
            onClick={handleAddRule}
            disabled={!draftRule.trim()}
          >
            <Plus className="size-3.5" />
            Add rule
          </SecondaryButton>
        </div>

        {config.rules.length > 0 ? (
          <ul className="divide-y divide-content/8 rounded-lg border border-content/10 bg-surface/60">
            {config.rules.map((item) => {
              const isEditing = editingId === item.id;
              return (
                <li
                  key={item.id}
                  className="flex items-start gap-2.5 px-3 py-2 text-[12px]"
                >
                  <input
                    type="checkbox"
                    checked={item.enabled}
                    onChange={(e) =>
                      updateTeamRule(item.id, { enabled: e.target.checked })
                    }
                    aria-label="Enable rule"
                    className="mt-0.5 shrink-0 cursor-pointer accent-accent"
                  />
                  {isEditing ? (
                    <div className="flex min-w-0 flex-1 gap-1.5">
                      <input
                        type="text"
                        value={editingText}
                        onChange={(e) => setEditingText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") handleSaveEdit(item.id);
                          if (e.key === "Escape") {
                            setEditingId(null);
                            setEditingText("");
                          }
                        }}
                        autoFocus
                        className="min-w-0 flex-1 rounded border border-content/20 bg-surface px-2 py-0.5 text-[12px] text-content focus:outline-none"
                      />
                      <SecondaryButton
                        type="button"
                        onClick={() => handleSaveEdit(item.id)}
                      >
                        Save
                      </SecondaryButton>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setEditingId(item.id);
                        setEditingText(item.text);
                      }}
                      title="Click to edit"
                      className={`min-w-0 flex-1 cursor-text text-left leading-relaxed ${
                        item.enabled
                          ? "text-content"
                          : "text-content/40 line-through"
                      }`}
                    >
                      {item.text}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => removeTeamRule(item.id)}
                    aria-label="Delete rule"
                    className="shrink-0 rounded p-1 text-content/35 transition-colors hover:bg-content/8 hover:text-content/80"
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-[11px] text-content/45">
            No shared rules yet. Add one above to apply it across all Irgats.
          </p>
        )}

        {teamFacts.length > 0 && (
          <div className="space-y-1.5 pt-1">
            <p className="text-[11px] font-medium text-content/50">
              Saved by Irgats in team memory ({teamFacts.length})
            </p>
            <ul className="divide-y divide-content/8 rounded-lg border border-content/8 bg-content/[0.02]">
              {teamFacts.map((fact) => (
                <li
                  key={`mem:${fact.index}`}
                  className="flex items-start justify-between gap-2 px-3 py-2 text-[11px] text-content/75"
                >
                  <span className="min-w-0 flex-1 leading-relaxed">
                    {fact.text}
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => promoteMemoryFact(fact.index, fact.text)}
                      className="rounded px-1.5 py-0.5 text-[11px] text-content/60 transition-colors hover:bg-content/10 hover:text-content"
                    >
                      Move to rules
                    </button>
                    <button
                      type="button"
                      onClick={() => forgetMemoryFact(fact.index)}
                      aria-label="Forget team memory entry"
                      className="rounded p-1 text-content/35 transition-colors hover:bg-content/8 hover:text-content/80"
                    >
                      <X className="size-3" />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {/* 2. Shared pre-approved commands */}
      <div className="space-y-2.5 border-t border-content/8 pt-4">
        <div>
          <h4 className="text-[12px] font-medium text-content">
            Shared pre-approved commands
          </h4>
          <p className="mt-0.5 text-[11px] text-content/50">
            Commands any Irgat can run without asking for approval (outbound
            messages and project path boundaries still require approval).
          </p>
        </div>

        <div className="flex gap-2">
          <input
            type="text"
            value={draftCommand}
            onChange={(e) => setDraftCommand(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                handleAddCommand();
              }
            }}
            placeholder="e.g. irgat-share"
            className="min-w-0 flex-1 rounded-lg border border-content/12 bg-surface px-3 py-1.5 font-mono text-[12px] text-content placeholder:font-sans placeholder:text-content/35 focus:border-content/30 focus:outline-none"
          />
          <SecondaryButton
            type="button"
            onClick={handleAddCommand}
            disabled={!draftCommand.trim()}
          >
            <Plus className="size-3.5" />
            Allow
          </SecondaryButton>
        </div>

        {config.preapproved.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {config.preapproved.map((entry) => (
              <span
                key={entry}
                className="inline-flex items-center gap-1 rounded-md border border-content/12 bg-surface px-2 py-0.5 font-mono text-[11px] text-content/80"
              >
                {entry}
                <button
                  type="button"
                  onClick={() => handleRemoveCommand(entry)}
                  aria-label={`Remove ${entry}`}
                  className="rounded p-0.5 text-content/40 hover:text-content"
                >
                  <X className="size-3" />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      {/* 3. Defaults for newly created Irgats */}
      <div className="space-y-2 border-t border-content/8 pt-4">
        <div>
          <h4 className="text-[12px] font-medium text-content">
            Defaults for new Irgats
          </h4>
          <p className="mt-0.5 text-[11px] text-content/50">
            Applied automatically whenever you create a new Irgat.
          </p>
        </div>

        <div className="divide-y divide-content/8 rounded-lg border border-content/10 bg-surface/60">
          <label className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-[12px]">
            <span className="min-w-0">
              <span className="block font-medium text-content">
                Auto-approve steps by default
              </span>
              <span className="block text-[11px] text-content/50">
                New Irgats run commands, edits, and tools without asking on
                every step (outbound sends still ask).
              </span>
            </span>
            <input
              type="checkbox"
              checked={defaults.defaultPermission === "allow"}
              onChange={(e) =>
                updateDefault({
                  defaultPermission: e.target.checked ? "allow" : "ask",
                })
              }
              className="shrink-0 cursor-pointer accent-accent"
            />
          </label>
          <label className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-[12px]">
            <span className="min-w-0">
              <span className="block font-medium text-content">
                Server &amp; account tools
              </span>
              <span className="block text-[11px] text-content/50">
                Enable Mac CLI tools and server helpers on new Irgats.
              </span>
            </span>
            <input
              type="checkbox"
              checked={defaults.allowTools === true}
              onChange={(e) => updateDefault({ allowTools: e.target.checked })}
              className="shrink-0 cursor-pointer accent-accent"
            />
          </label>
          <label className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-[12px]">
            <span className="min-w-0">
              <span className="block font-medium text-content">
                Feed access
              </span>
              <span className="block text-[11px] text-content/50">
                Allow new Irgats to read and post to the Feed.
              </span>
            </span>
            <input
              type="checkbox"
              checked={defaults.allowFeed === true}
              onChange={(e) => updateDefault({ allowFeed: e.target.checked })}
              className="shrink-0 cursor-pointer accent-accent"
            />
          </label>
          <label className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-[12px]">
            <span className="min-w-0">
              <span className="block font-medium text-content">
                Apple Reminders
              </span>
              <span className="block text-[11px] text-content/50">
                Allow new Irgats to read and update Apple Reminders.
              </span>
            </span>
            <input
              type="checkbox"
              checked={defaults.allowReminders === true}
              onChange={(e) =>
                updateDefault({ allowReminders: e.target.checked })
              }
              className="shrink-0 cursor-pointer accent-accent"
            />
          </label>
        </div>
      </div>
    </section>
  );
}
