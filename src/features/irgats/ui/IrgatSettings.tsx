import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { isImeComposition } from "../../../shared/lib/keyboard";
import { useLockOverscroll } from "../../../shared/hooks/useLockOverscroll";
import { Popover } from "../../../shared/ui/Popover";
import { SearchableSelect } from "../../../shared/ui/SearchableSelect";
import {
  Activity,
  CheckList,
  ChevronRight,
  Sparkles,
  StickyNote,
} from "../../../shared/ui/icons";
import type { HarnessId, RuntimeMode } from "../../sessions/model/session";
import { AccessPicker } from "../../sessions/ui/AccessPicker";
import { ModelPicker, ModelSettingRows } from "../../sessions/ui/ModelPicker";
import { PixelMascot } from "../../projects/ui/PixelMascot";
import {
  defaultIrgatName,
  findIrgat,
  normalizeAbilities,
  saveIrgatAbilities,
  saveIrgatDefaultChoice,
  saveIrgatMascot,
  saveIrgatName,
  saveIrgatRuntimeMode,
  subscribeIrgats,
  updateIrgat,
  type IrgatChoice,
  type IrgatLook,
  irgatShowsStartedSessions,
} from "../model/irgat";
import type { IrgatFiles } from "../model/irgatFiles";
import {
  RULE_CATEGORIES,
  RULE_LEVEL_LABEL,
  RULE_LEVELS,
  normalizePreapproved,
  saveIrgatRules,
  type IrgatRuleLevel,
  type IrgatRules,
} from "../model/irgatRules";
import { memoryLines } from "../model/irgatMemory";
import { irgatToolsAllowed } from "../model/irgatScope";
import { ConfirmConversationReset } from "./ConfirmReset";
import { IrgatMailAccess } from "./IrgatMailAccess";
import { IrgatProjects } from "./IrgatProjects";
import { IrgatSecretAccess } from "./IrgatSecretAccess";
import { ColorPicker, MascotPicker, SwitchRow } from "./irgatPanelParts";

/** The pages its settings open over themselves in the overview. */
export type IrgatSettingsPage = "soul" | "memory" | "state" | "playbook";

/** How the Irgat's conversation runs, which its settings read and change. */
export type IrgatSettingsControls = {
  /** Its conversation's folder, which the model picker reads settings from. */
  cwd: string;
  harness: HarnessId;
  model: string;
  modelSettings: Record<string, string>;
  runtimeMode: RuntimeMode;
  busy?: boolean;
  onModelChange: (harness: HarnessId, model: string) => void;
  onModelSettingsChange: (settings: Record<string, string>) => void;
  onRuntimeModeChange: (mode: RuntimeMode) => void;
  onReset?: () => Promise<void>;
};

type Props = IrgatSettingsControls & {
  irgatId: string;
  agent: IrgatLook;
  /** Its soul and memory, to show what each page holds. */
  files: IrgatFiles | undefined;
  onOpenPage: (page: IrgatSettingsPage) => void;
};

/**
 * Who the Irgat is and how it works, on the overview's Settings tab: its
 * name, face, model and projects, with its soul and memory a click away.
 */
export function IrgatSettings({
  irgatId,
  agent,
  files,
  onOpenPage,
  cwd,
  harness,
  model,
  modelSettings,
  runtimeMode,
  busy = false,
  onModelChange,
  onModelSettingsChange,
  onRuntimeModeChange,
  onReset,
}: Props) {
  const lock = useLockOverscroll<HTMLDivElement>();
  const shown = useSyncExternalStore(
    subscribeIrgats,
    () => {
      const irgat = findIrgat(irgatId);
      return !!irgat && irgatShowsStartedSessions(irgat);
    },
  );
  const folders = useSyncExternalStore(
    subscribeIrgats,
    () => findIrgat(irgatId)?.useSidebarFolders === true,
  );
  const tools = useSyncExternalStore(subscribeIrgats, () => {
    const irgat = findIrgat(irgatId);
    return !!irgat && irgatToolsAllowed(irgat);
  });
  const feed = useSyncExternalStore(
    subscribeIrgats,
    () => findIrgat(irgatId)?.allowFeed === true,
  );
  // With its own default the picker sets that too; else new chats and runs
  // follow the chat they start from (resolveIrgatChoice).
  const hasDefault = useSyncExternalStore(
    subscribeIrgats,
    () => !!findIrgat(irgatId)?.defaultChoice,
  );
  const reminders = useSyncExternalStore(
    subscribeIrgats,
    () => findIrgat(irgatId)?.allowReminders === true,
  );
  return (
    <div
      ref={lock}
      className="min-h-0 flex-1 overflow-y-auto overscroll-none px-4 pb-6 pt-2"
      data-irgat-settings
    >
      <div className="flex flex-col items-center pb-2 pt-4">
        <LookButton irgatId={irgatId} agent={agent} />
        <NameField key={irgatId} irgatId={irgatId} fallback={agent.mascot} />
      </div>

      <GroupHeading
        title="What it can do"
        description="The other Irgats, and Asistan, pick who gets a job from this list. It keeps the list current itself; you can change it."
      />
      <SettingGroup>
        <AbilitiesField key={irgatId} irgatId={irgatId} />
      </SettingGroup>

      <GroupHeading title="Model" />
      <SettingGroup>
        <SettingRow
          label="Model"
          description="What it thinks and replies with."
        >
          <ModelPicker
            harness={harness}
            model={model}
            values={modelSettings}
            project={cwd}
            hideSettings
            side="bottom"
            variant="plain"
            onChange={onModelChange}
            onSettingsChange={onModelSettingsChange}
          />
        </SettingRow>
        <ModelSettingRows
          harness={harness}
          model={model}
          values={modelSettings}
          side="bottom"
          onSettingsChange={onModelSettingsChange}
          row={({ label, control }) => (
            <SettingRow label={label}>{control}</SettingRow>
          )}
        />
        <SettingRow
          label="Permissions"
          description={
            hasDefault
              ? "What it may do without asking, here and in its new chats. Habits and task check-ins use it too, but always edit files without asking, since nobody watches them step by step."
              : "What it may do without asking in this chat. New chats, habits and task check-ins follow the chat they start from; habits and check-ins always edit files without asking."
          }
        >
          <AccessPicker
            value={runtimeMode}
            harness={harness}
            onChange={(mode) => {
              onRuntimeModeChange(mode);
              // Its own default, when it has one: what it starts next uses it.
              saveIrgatRuntimeMode(irgatId, mode);
            }}
            busy={busy}
            side="bottom"
            variant="plain"
          />
        </SettingRow>
      </SettingGroup>

      <DefaultModelGroup
        irgatId={irgatId}
        cwd={cwd}
        fallback={{ harness, model, modelSettings, runtimeMode }}
      />

      <RulesGroup irgatId={irgatId} fullAccess={runtimeMode === "full-access"} />

      <GroupHeading
        title="Soul and memory"
        description="What it always keeps in mind, and what it has learned."
      />
      <SettingGroup>
        <PageLink
          icon={Sparkles}
          label="Soul"
          description="Who it is and how it works."
          onClick={() => onOpenPage("soul")}
        />
        <PageLink
          icon={StickyNote}
          label="Memory"
          description={memorySummary(files)}
          onClick={() => onOpenPage("memory")}
        />
        <PageLink
          icon={Activity}
          label="State"
          description="Live inventory and status it keeps current."
          onClick={() => onOpenPage("state")}
        />
        <PageLink
          icon={CheckList}
          label="Playbook"
          description="Procedures and safety rules it follows."
          onClick={() => onOpenPage("playbook")}
        />
      </SettingGroup>

      <GroupHeading
        title="Projects"
        description="It can see every session, note and folder in these."
      />
      <SettingGroup>
        <IrgatProjects irgatId={irgatId} projects={agent.projects} />
      </SettingGroup>

      <GroupHeading
        title="Mail access"
        description="Which mailboxes this Irgat can read and prepare drafts in. It can never send without your approval."
      />
      <SettingGroup>
        <IrgatMailAccess irgatId={irgatId} />
      </SettingGroup>

      <GroupHeading
        title="App access"
        description="What it may reach beyond its projects. Asistan always has all of them."
      />
      <SettingGroup>
        <SwitchRow
          label="Server and account tools"
          description="Coolify, Cloudflare, Stripe, server checks and the whole Vault list. On by default only for an Irgat with no projects."
          on={tools}
          onChange={(on) =>
            updateIrgat(irgatId, (irgat) => ({
              ...irgat,
              allowTools: on,
              toolsAccess: on ? "all" : "none",
            }))
          }
        />
        <SwitchRow
          label="Feed"
          description="Read your interests and add posts. The Feed's collector has this anyway."
          on={feed}
          onChange={(on) =>
            updateIrgat(irgatId, ({ allowFeed: _, ...irgat }) =>
              on ? { ...irgat, allowFeed: true } : irgat,
            )
          }
        />
        <SwitchRow
          label="Apple Reminders"
          description="Read, add and tick off your reminders, which sync to your iPhone and Watch."
          on={reminders}
          onChange={(on) =>
            updateIrgat(irgatId, ({ allowReminders: _, ...irgat }) =>
              on ? { ...irgat, allowReminders: true } : irgat,
            )
          }
        />
      </SettingGroup>

      <GroupHeading
        title="Vault & 1Password"
        description="Which saved secrets it may use and whether it may fill your 1Password logins. Values it asks for in its own chats always work."
      />
      <SettingGroup>
        <IrgatSecretAccess irgatId={irgatId} />
      </SettingGroup>

      <GroupHeading title="Sessions it starts" />
      <SettingGroup>
        <SwitchRow
          label="Show sessions in sidebar"
          description="Sessions it starts appear in your project sidebar. Hidden ones stay saved and open from its overview."
          on={shown}
          onChange={(on) =>
            updateIrgat(irgatId, (irgat) => ({
              ...irgat,
              showStartedSessionsInSidebar: on,
            }))
          }
        />
        {/* Hidden sessions have no sidebar folder to go in. */}
        <SwitchRow
          label="Group in a folder"
          description={`Sessions it starts go in a “${agent.name}” folder in your project sidebar.`}
          on={shown && folders}
          disabled={!shown}
          onChange={(on) =>
            updateIrgat(irgatId, ({ useSidebarFolders: _, ...irgat }) =>
              on ? { ...irgat, useSidebarFolders: true } : irgat,
            )
          }
        />
      </SettingGroup>

      {onReset ? (
        <>
          <GroupHeading title="Conversation" />
          <ConfirmConversationReset name={agent.name} onConfirm={onReset}>
            {(open, ref) => (
              <SettingGroup>
                <SettingRow
                  label="Reset conversation"
                  description="Clear all messages and start fresh. Its soul, memory and habits stay."
                >
                  <button
                    ref={ref}
                    type="button"
                    onClick={open}
                    className="rounded-md border border-stroke px-3 py-1.5 text-[12px] text-red-400 hover:bg-red-500/10"
                  >
                    Reset
                  </button>
                </SettingRow>
              </SettingGroup>
            )}
          </ConfirmConversationReset>
        </>
      ) : null}
    </div>
  );
}

/**
 * The model its new chats, habits, task check-ins and group seats start with.
 * Until one is set they follow the chat they start from.
 */
function DefaultModelGroup({
  irgatId,
  cwd,
  fallback,
}: {
  irgatId: string;
  cwd: string;
  /** Its main chat's model, which a new default starts from. */
  fallback: {
    harness: HarnessId;
    model: string;
    modelSettings: Record<string, string>;
    runtimeMode: RuntimeMode;
  };
}) {
  const stored = useSyncExternalStore(subscribeIrgats, () =>
    JSON.stringify(findIrgat(irgatId)?.defaultChoice ?? null),
  );
  const choice = JSON.parse(stored) as IrgatChoice | null;
  return (
    <>
      <GroupHeading
        title="Default for new chats"
        description="New chats, habits, task check-ins and group chats use this."
      />
      <SettingGroup>
        <SwitchRow
          label="Follow its chat"
          description="Use the model of the chat it starts from."
          on={!choice}
          onChange={(on) =>
            saveIrgatDefaultChoice(
              irgatId,
              on
                ? undefined
                : {
                    harness: fallback.harness,
                    model: fallback.model,
                    modelSettings: fallback.modelSettings,
                    runtimeMode: fallback.runtimeMode,
                  },
            )
          }
        />
        {choice ? (
          <>
            <SettingRow label="Default model">
              <ModelPicker
                harness={choice.harness}
                model={choice.model}
                values={choice.modelSettings ?? {}}
                project={cwd}
                hideSettings
                side="bottom"
                variant="plain"
                onChange={(harness, model) =>
                  saveIrgatDefaultChoice(irgatId, {
                    harness,
                    model,
                    ...(choice.runtimeMode ? { runtimeMode: choice.runtimeMode } : {}),
                    // Effort belongs to one model; a new one starts fresh.
                    ...(harness === choice.harness && model === choice.model
                      ? { modelSettings: choice.modelSettings }
                      : {}),
                  })
                }
                onSettingsChange={(modelSettings) =>
                  saveIrgatDefaultChoice(irgatId, { ...choice, modelSettings })
                }
              />
            </SettingRow>
            <ModelSettingRows
              harness={choice.harness}
              model={choice.model}
              values={choice.modelSettings ?? {}}
              side="bottom"
              onSettingsChange={(modelSettings) =>
                saveIrgatDefaultChoice(irgatId, { ...choice, modelSettings })
              }
              row={({ label, control }) => (
                <SettingRow label={label}>{control}</SettingRow>
              )}
            />
          </>
        ) : null}
      </SettingGroup>
    </>
  );
}

const LEVEL_OPTIONS = RULE_LEVELS.map((level) => ({
  value: level,
  label: RULE_LEVEL_LABEL[level],
}));

/**
 * When its agent stops to ask before a step: what the app answers for you,
 * per kind of step. "Ask me" everywhere is how it works without rules.
 */
function RulesGroup({
  irgatId,
  fullAccess,
}: {
  irgatId: string;
  /** Its chat never stops to ask, so the rules only reach what it starts. */
  fullAccess: boolean;
}) {
  const stored = useSyncExternalStore(subscribeIrgats, () =>
    JSON.stringify(findIrgat(irgatId)?.rules ?? {}),
  );
  const rules = JSON.parse(stored) as IrgatRules;
  const listed = RULE_CATEGORIES.some(({ id }) => rules[id] === "preapproved");
  const save = (next: IrgatRules) => saveIrgatRules(irgatId, next);
  return (
    <>
      <GroupHeading
        title="Rules"
        description={
          fullAccess
            ? "With Full access its own chat never stops to ask, so these apply only to the sessions it starts. Pick another permission mode above to use them in its chat too."
            : "When it, or a session it started, stops to ask before a step: what to answer for you. The app enforces these, whatever its instructions say."
        }
      />
      <SettingGroup>
        {RULE_CATEGORIES.map((category) => (
          <SettingRow
            key={category.id}
            label={category.label}
            description={category.description}
          >
            <SearchableSelect
              label={category.label}
              value={rules[category.id] ?? "ask"}
              options={LEVEL_OPTIONS}
              variant="pill"
              searchable={false}
              onChange={(value) =>
                save({ ...rules, [category.id]: value as IrgatRuleLevel })
              }
            />
          </SettingRow>
        ))}
        {listed ? (
          <PreapprovedList
            key={stored}
            entries={rules.preapproved ?? []}
            onSave={(preapproved) => save({ ...rules, preapproved })}
          />
        ) : null}
      </SettingGroup>
    </>
  );
}

/** What "Only if listed" lets through, one entry per line. */
function PreapprovedList({
  entries,
  onSave,
}: {
  entries: string[];
  onSave: (entries: string[]) => void;
}) {
  const [text, setText] = useState(entries.join("\n"));
  const commit = () => {
    const next = normalizePreapproved(text.split("\n"));
    if (next.join("\n") !== entries.join("\n")) onSave(next);
  };
  return (
    <label className="flex flex-col gap-1.5 px-3 py-2.5">
      <span className="text-[13px] leading-5 text-content/90">Listed</span>
      <span className="text-[12px] leading-5 text-content/40">
        One per line: a command it starts with, like “npm test”, or part of a
        file path, like “docs/”.
      </span>
      <textarea
        aria-label="Listed steps"
        value={text}
        rows={4}
        spellCheck={false}
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
        className="mt-1 w-full resize-y rounded-md border border-stroke bg-transparent px-2 py-1.5 font-mono text-[12px] leading-5 text-content outline-none focus:bg-content/5"
      />
    </label>
  );
}

/** How many facts it remembers, under the Memory row. */
function memorySummary(files: IrgatFiles | undefined): string {
  if (!files) return "Loading…";
  const count = memoryLines(files.memory).length;
  return count === 0
    ? "Nothing remembered yet."
    : count === 1
      ? "1 thing remembered."
      : `${count} things remembered.`;
}

/** A row that opens one of its pages over the settings. */
function PageLink({
  icon: Icon,
  label,
  description,
  onClick,
}: {
  icon: typeof Sparkles;
  label: string;
  description: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex min-h-12 items-center gap-3 px-3 py-2 text-left first:rounded-t-xl last:rounded-b-xl hover:bg-content/5"
    >
      <Icon className="size-3.5 shrink-0 text-content/60" strokeWidth={1.75} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-[13px] leading-5 text-content/90">{label}</span>
        <span className="truncate text-[12px] leading-5 text-content/40">
          {description}
        </span>
      </span>
      <ChevronRight className="size-3.5 shrink-0 text-content/40" strokeWidth={1.75} />
    </button>
  );
}

/** A titled group of settings, with what it covers under the title. */
function GroupHeading({
  title,
  description,
}: {
  title: string;
  description?: string;
}) {
  return (
    <div className="px-1 pb-2 pt-7">
      <h4 className="text-[12px] font-medium text-content/70">{title}</h4>
      {description ? (
        <p className="text-[12px] leading-5 text-content/40">{description}</p>
      ) : null}
    </div>
  );
}

/** Settings that belong together, in one card with a line between rows. */
function SettingGroup({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-col divide-y divide-stroke rounded-xl border border-stroke bg-content/[0.02]">
      {children}
    </div>
  );
}

/**
 * A setting's name and what it does on the left, its control on the right.
 * In a narrow panel the control drops under its name rather than cutting it.
 */
function SettingRow({
  label,
  description,
  children,
}: {
  label: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-12 flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2">
      <div className="flex min-w-0 flex-1 basis-36 flex-col">
        <span className="text-[13px] leading-5 text-content/90">{label}</span>
        {description ? (
          <span className="text-[12px] leading-5 text-content/40">
            {description}
          </span>
        ) : null}
      </div>
      <div className="ml-auto flex max-w-full shrink-0 items-center justify-end pr-1.5 text-[12px] text-content/85">
        {children}
      </div>
    </div>
  );
}

/** The Irgat's face, which opens its mascots and colors in a popover. */
function LookButton({ irgatId, agent }: { irgatId: string; agent: IrgatLook }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={anchor}
        type="button"
        aria-label="Change mascot and color"
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Change mascot and color"
        onClick={() => setOpen((value) => !value)}
        className={`grid size-20 shrink-0 place-items-center rounded-2xl border border-stroke hover:bg-content/8 ${
          open ? "bg-content/8" : "bg-content/4"
        }`}
      >
        <PixelMascot
          name={agent.mascot}
          color={agent.color}
          className="size-12 shrink-0"
        />
      </button>
      {open ? (
        <Popover
          anchor={anchor}
          side="bottom"
          align="center"
          width={272}
          constrainHeight={false}
          onDismiss={() => setOpen(false)}
          role="dialog"
          aria-label="Mascot and color"
          className="flex flex-col gap-3 p-3"
        >
          <MascotPicker
            columns={5}
            current={agent.mascot}
            color={agent.color}
            onPick={(mascot) => saveIrgatMascot(irgatId, mascot)}
          />
          <div className="h-px bg-content/10" />
          <ColorPicker
            inline
            columns={5}
            current={agent.color}
            onPick={(color) =>
              updateIrgat(irgatId, (irgat) => ({ ...irgat, color }))
            }
          />
        </Popover>
      ) : null}
    </>
  );
}

/** Its abilities, one per line, saved when the field loses focus. */
const savedAbilities = (irgatId: string) =>
  findIrgat(irgatId)?.abilities ?? [];

function AbilitiesField({ irgatId }: { irgatId: string }) {
  const saved = () => savedAbilities(irgatId);
  const [draft, setDraft] = useState(() => saved().join("\n"));
  const editing = useRef(false);
  // The Irgat updates its own list while the settings are open.
  useEffect(
    () =>
      subscribeIrgats(() => {
        if (!editing.current) setDraft(savedAbilities(irgatId).join("\n"));
      }),
    [irgatId],
  );
  const commit = () => {
    const next = normalizeAbilities(draft.split("\n"));
    if (next.join("\n") !== saved().join("\n")) saveIrgatAbilities(irgatId, next);
    setDraft(next.join("\n"));
  };
  return (
    <label className="flex flex-col gap-1.5 px-3 py-2.5">
      <span className="text-[12px] leading-5 text-content/40">
        One per line, like “summarize my mail” or “publish the website”.
        Empty means it has not said yet.
      </span>
      <textarea
        aria-label="What it can do"
        value={draft}
        rows={4}
        placeholder="It fills this in the next time you talk to it."
        onChange={(event) => setDraft(event.target.value)}
        onFocus={() => (editing.current = true)}
        onBlur={() => {
          editing.current = false;
          commit();
        }}
        className="mt-1 w-full resize-y rounded-md border border-stroke bg-transparent px-2 py-1.5 text-[12.5px] leading-5 text-content outline-none placeholder:text-content/35 focus:bg-content/5"
      />
    </label>
  );
}

/** The Irgat's name, edited in place; empty goes back to its mascot's name. */
const savedName = (irgatId: string) => findIrgat(irgatId)?.name ?? "";

function NameField({ irgatId, fallback }: { irgatId: string; fallback: string }) {
  const saved = () => savedName(irgatId);
  const [draft, setDraft] = useState(saved);
  const editing = useRef(false);
  // A reset clears the name while its settings are open.
  useEffect(
    () =>
      subscribeIrgats(() => {
        if (!editing.current) setDraft(savedName(irgatId));
      }),
    [irgatId],
  );
  const placeholder = defaultIrgatName(fallback);
  const save = () => {
    const name = draft.trim().slice(0, 40);
    if (name !== saved()) saveIrgatName(irgatId, name);
    setDraft(name);
  };
  return (
    <input
      aria-label="Name"
      value={draft}
      placeholder={placeholder}
      maxLength={40}
      onChange={(event) => setDraft(event.target.value)}
      onFocus={() => (editing.current = true)}
      onBlur={() => {
        editing.current = false;
        save();
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" && !isImeComposition(event.nativeEvent)) {
          event.currentTarget.blur();
        }
        if (event.key === "Escape") {
          setDraft(saved());
          event.currentTarget.blur();
        }
      }}
      className="mt-3 h-8 w-full max-w-64 rounded-md bg-transparent px-2 text-center text-[15px] font-medium text-content outline-none placeholder:text-content/60 hover:bg-content/5 focus:bg-content/5"
    />
  );
}
