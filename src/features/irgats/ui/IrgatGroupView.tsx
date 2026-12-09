import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Popover } from "../../../shared/ui/Popover";
import { Shimmer } from "../../../shared/ui/Shimmer";
import {
  CircleHelp,
  Clock,
  CornerDownRight,
  RotateCcw,
  Shield,
  Square,
  UserAdd,
  X,
} from "../../../shared/ui/icons";
import type { ApprovalDecision } from "../../../integrations/harness/core/types";
import type { OpenFileFn } from "../../search/model/search";
import { resolveModel } from "../../sessions/model/models";
import { HARNESS_LABEL, type Session } from "../../sessions/model/session";
import { AgentMarkdown } from "../../sessions/ui/AgentMarkdown";
import { AttachmentChip } from "../../sessions/ui/AttachmentChip";
import { HarnessIcon } from "../../sessions/ui/HarnessIcon";
import { QuestionForm } from "../../sessions/ui/QuestionForm";
import { sessionApprovalBrief } from "../../sessions/model/approvalBrief";
import { ArtifactCard } from "../../artifacts/ui/ArtifactCard";
import { IrgatChatCards } from "./IrgatChatCards";
import type { UserQuestionReply } from "../../sessions/model/userQuestion";
import {
  useIrgatGroup,
  useIrgatGroupMessages,
  useIrgatGroupRun,
  type GroupMemberView,
} from "../hooks/useIrgatGroup";
import { irgatLook, irgatState, listIrgats } from "../model/irgat";
import {
  defaultPicked,
  mentionHandle,
  mentionedMembers,
} from "../model/irgatGroupMentions";
import {
  seatReply,
  type GroupHold,
  type IrgatGroupRunner,
} from "../model/irgatGroupRunner";
import {
  addIrgatGroupMember,
  clearIrgatGroupMessages,
  irgatGroupViewKey,
  renameIrgatGroup,
  MIN_GROUP_MEMBERS,
  removeIrgatGroupMember,
  updateIrgatGroup,
  type IrgatGroupMessage,
  type IrgatGroupMode,
} from "../model/irgatGroups";
import { applyAdhdCommand, parseAdhdCommand } from "../../adhd/model/adhdMode";
import { AdhdModeChip } from "../../adhd/ui/AdhdModeChip";
import { getComposerDraft } from "../../sessions/model/draftCache";
import { IrgatComposer } from "./IrgatComposer";
import { GroupMascots } from "./IrgatGroupRail";
import { IrgatRailMascot } from "./IrgatRailMascot";

type Props = {
  groupId: string;
  runner: IrgatGroupRunner;
  /** The hidden session of the member replying now, whose reply streams in. */
  liveSeat?: Session;
  /** The view covers the workspace and owns the voice shortcuts. */
  visible?: boolean;
  focusToken?: number;
  onApproval?: (
    seatId: string,
    requestId: number,
    decision: ApprovalDecision,
  ) => void;
  /** Answers a question (AskUserQuestion) the speaking seat asked. */
  onQuestionReply?: (
    seatId: string,
    requestId: number,
    reply: UserQuestionReply,
  ) => void;
  onQuestionInteraction?: (seatId: string, requestId: number) => void;
  onOpenFile?: OpenFileFn;
  /** Opens a document or visual a member saved, beside that member's chat. */
  onOpenArtifact?: (irgatId: string, artifactId: string) => void;
};

const CHIP =
  "inline-flex h-6 items-center gap-1 rounded-full border px-2 text-[11.5px] leading-none transition-colors";

const MODE_HINT: Record<IrgatGroupMode, string> = {
  auto: "The best fit replies; everyone when you ask all",
  round: "Everyone replies in order",
  pick: "Only picked or @mentioned reply",
};

const MODE_INTRO: Record<IrgatGroupMode, string> = {
  auto: "The member whose abilities fit your message replies. Ask everyone (\u201cwhat do you all think?\u201d) and they reply in order, and anyone with nothing to add stays quiet.",
  round:
    "Everyone replies in order, and each reads the replies before it, so the second builds on or challenges the first. A member with nothing to add may stay quiet.",
  pick: "Only the members you pick above the composer, or @mention, reply.",
};

function modelName(message: Pick<IrgatGroupMessage, "harness" | "model">) {
  if (!message.harness) return undefined;
  try {
    return message.model
      ? resolveModel(message.harness, message.model).name
      : HARNESS_LABEL[message.harness];
  } catch {
    return message.model;
  }
}

function clock(at: number): string {
  return new Date(at).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * A group room: the user and several Irgats in one conversation. Members
 * reply in turn, each reading the ones before it; @mentions pick who replies,
 * and a reply that mentions another member can hand it the floor.
 */
export function IrgatGroupView({
  groupId,
  runner,
  liveSeat,
  visible = true,
  focusToken,
  onApproval,
  onQuestionReply,
  onQuestionInteraction,
  onOpenFile,
  onOpenArtifact,
}: Props) {
  const { group, name, members } = useIrgatGroup(groupId);
  const messages = useIrgatGroupMessages(groupId);
  const run = useIrgatGroupRun(runner, groupId);
  // The composer restores a saved draft without reporting it, so start there.
  const [draft, setDraft] = useState(
    () => getComposerDraft(irgatGroupViewKey(groupId)) ?? "",
  );
  const [adhdNote, setAdhdNote] = useState<string | null>(null);
  const mode = group?.mode ?? "round";
  // A pick belongs to the mode it was made in: switching modes starts over.
  const [pick, setPick] = useState<{ mode: IrgatGroupMode; ids: string[] } | null>(
    null,
  );
  const picked = pick?.mode === mode ? pick.ids : null;
  const setPicked = (ids: string[] | null) =>
    setPick(ids ? { mode, ids } : null);
  const memberIds = members.map((member) => member.id).join("|");
  // Routing reads each member's role; have them before the first message.
  useEffect(() => void runner.warm(groupId), [runner, groupId, memberIds]);
  const effectivePicked = useMemo(
    () =>
      (picked ?? defaultPicked(mode, members)).filter((id) =>
        members.some((member) => member.id === id),
      ),
    // Members are compared by id, not identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [picked, mode, memberIds],
  );
  const mentioned = useMemo(
    () => mentionedMembers(draft, members),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [draft, memberIds],
  );
  const busy = !!run.speaking || run.queue.length > 0;
  const byId = useMemo(
    () => new Map(members.map((member) => [member.id, member])),
    [members],
  );
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const liveText = seatReply(liveSeat);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [messages.length, liveText, run.speaking?.irgatId, visible]);

  if (!group) {
    return (
      <div className="grid h-full place-items-center p-8 text-center text-[13px] text-content/55">
        This group chat was deleted.
      </div>
    );
  }

  const send = (text: string, attachments: Parameters<IrgatGroupRunner["send"]>[2]) => {
    // /i-have-adhd and the stop phrases change the room's mode, not the talk.
    const command = attachments.length ? null : parseAdhdCommand(text);
    const adhdReply = command
      ? applyAdhdCommand(irgatGroupViewKey(groupId), command)
      : null;
    if (adhdReply) {
      setAdhdNote(adhdReply);
      return true;
    }
    setAdhdNote(null);
    if (
      mode !== "auto" &&
      !mentionedMembers(text, members).length &&
      !effectivePicked.length
    )
      return false;
    pinned.current = true;
    const posted = runner.send(groupId, text, attachments, effectivePicked);
    if (!posted) return false;
    setPicked(null);
    return true;
  };
  const togglePicked = (id: string) =>
    setPicked(
      effectivePicked.includes(id)
        ? effectivePicked.filter((entry) => entry !== id)
        : members
            .map((member) => member.id)
            .filter((entry) => entry === id || effectivePicked.includes(entry)),
    );
  const pending = new Set([
    ...(run.speaking ? [run.speaking.irgatId] : []),
    ...run.queue,
  ]);
  const lastReply = [...messages]
    .reverse()
    .find((message) => message.role === "irgat" && message.text.trim());
  const nobodyReplies =
    mode !== "auto" && !mentioned.length && !effectivePicked.length;

  return (
    <div
      data-irgat-group-view={groupId}
      className="flex h-full min-h-0 flex-col font-sans"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !busy || event.defaultPrevented) return;
        // Escape while typing is the composer's: it stops only an empty one.
        const target = event.target as HTMLElement | null;
        if (target?.closest("textarea, input, [contenteditable='true']")) return;
        event.preventDefault();
        void runner.stop(groupId);
      }}
    >
      <GroupHeader
        groupId={groupId}
        name={name}
        members={members}
        mode={mode}
        autoHandoff={group.autoHandoff}
        busy={busy}
        hasMessages={messages.length > 0}
      />
      <div
        ref={scroller}
        onScroll={(event) => {
          const el = event.currentTarget;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-4 px-4 py-5">
          {members.length < MIN_GROUP_MEMBERS ? (
            <p
              role="status"
              className="rounded-lg border border-accent/30 bg-accent/8 px-3 py-2 text-[12.5px] text-content/80"
            >
              Only {members.length === 1 ? "one Irgat is" : "no Irgats are"} left
              in this room. Add another from the header to keep it a group.
            </p>
          ) : null}
          {messages.length === 0 && !busy ? (
            <GroupIntro members={members} mode={mode} />
          ) : null}
          {messages.map((message, index) => (
            <GroupMessageRow
              key={message.id}
              message={message}
              member={message.irgatId ? byId.get(message.irgatId) : undefined}
              members={members}
              answered={(irgatId) =>
                pending.has(irgatId) ||
                messages
                  .slice(index + 1)
                  .some((later) => later.irgatId === irgatId && later.role !== "user")
              }
              repliedTo={
                message.trigger
                  ? messages.find((entry) => entry.id === message.trigger!.messageId)
                  : undefined
              }
              onAsk={(irgatId, kind) => {
                pinned.current = true;
                runner.ask(groupId, irgatId, message.id, kind);
              }}
              onRetry={
                message.role === "notice" && message.irgatId
                  ? () => {
                      const anchor = [...messages.slice(0, index)]
                        .reverse()
                        .find((entry) => entry.role !== "notice");
                      if (anchor)
                        runner.ask(groupId, message.irgatId!, anchor.id, "handoff");
                    }
                  : undefined
              }
              onOpenFile={onOpenFile}
              onOpenArtifact={onOpenArtifact}
            />
          ))}
          {run.speaking ? (
            <LiveReply
              member={byId.get(run.speaking.irgatId)}
              seat={liveSeat?.id === run.speaking.seatId ? liveSeat : undefined}
              text={liveSeat?.id === run.speaking.seatId ? liveText : ""}
              queue={run.queue.flatMap((id) => byId.get(id) ?? [])}
              onStop={() => void runner.stop(groupId)}
              onApproval={onApproval}
              onQuestionReply={onQuestionReply}
              onQuestionInteraction={onQuestionInteraction}
              onOpenFile={onOpenFile}
            />
          ) : null}
        </div>
      </div>
      <div className="shrink-0">
        {run.hold ? (
          <GroupStatusBar
            hold={run.hold}
            member={byId.get(run.hold.irgatId)}
            seat={liveSeat?.id === run.hold.seatId ? liveSeat : undefined}
            waiting={run.queue.length}
            onJump={() => {
              const target = scroller.current?.querySelector<HTMLElement>(
                "[data-group-approval], [data-group-question]",
              );
              target?.scrollIntoView?.({ block: "center", behavior: "smooth" });
              target?.querySelector<HTMLElement>("button, input, textarea")?.focus();
            }}
            onRetry={() => void runner.retry(groupId)}
            onSkip={() => void runner.skip(groupId)}
          />
        ) : null}
        <ReplyChips
          members={members}
          mode={mode}
          picked={effectivePicked}
          mentioned={mentioned}
          onToggle={togglePicked}
        />
        {adhdNote ? (
          <p
            role="status"
            className="mx-auto w-full max-w-4xl px-3 pb-1 text-[11.5px] text-content/55"
          >
            {adhdNote}
          </p>
        ) : null}
        {nobodyReplies && draft.trim() ? (
          <p className="mx-auto w-full max-w-4xl px-3 pb-1 text-[11.5px] text-content/50">
            Pick who replies above, or address someone with @.
          </p>
        ) : null}
        <IrgatComposer
          sessionId={irgatGroupViewKey(groupId)}
          computerUse={false}
          name={name}
          placeholder={`Message ${name} — type @ to address one member`}
          voiceEnabled={visible}
          hotkeys={visible}
          busy={busy}
          onStop={() => void runner.stop(groupId)}
          voiceReply={
            lastReply && !busy ? { id: lastReply.id, text: lastReply.text } : null
          }
          focusToken={focusToken}
          mentions={members}
          onDraftChange={setDraft}
          onSubmit={send}
          // The room's own switch, keyed like /i-have-adhd and the runner.
          tools={
            <div className="flex shrink-0 items-center gap-0.5 text-[11px] text-content/55">
              <AdhdModeChip
                session={{ id: irgatGroupViewKey(groupId) }}
                variant="composer"
              />
            </div>
          }
          controls={
            busy ? (
              <button
                type="button"
                onClick={() => void runner.stop(groupId)}
                className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-[12px] text-content/65 hover:bg-content/8 hover:text-content"
              >
                <Square className="size-3" strokeWidth={2} />
                Stop round
              </button>
            ) : (
              <span className="px-1 text-[11.5px] text-content/40">
                {MODE_HINT[mode]}
              </span>
            )
          }
        />
      </div>
    </div>
  );
}

function GroupHeader({
  groupId,
  name,
  members,
  mode,
  autoHandoff,
  busy,
  hasMessages,
}: {
  groupId: string;
  name: string;
  members: readonly GroupMemberView[];
  mode: IrgatGroupMode;
  autoHandoff: boolean;
  busy: boolean;
  hasMessages: boolean;
}) {
  const [adding, setAdding] = useState<HTMLButtonElement | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [clearing, setClearing] = useState(false);
  const candidates = adding
    ? listIrgats().filter((irgat) => !members.some((m) => m.id === irgat.id))
    : [];
  return (
    <header
      className="flex shrink-0 flex-col gap-1.5 border-b border-stroke px-4 py-2"
      data-tauri-drag-region="deep"
    >
      <div className="flex min-w-0 items-center gap-2">
        <GroupMascots members={members} size="size-5" />
        {renaming ? (
          <input
            autoFocus
            aria-label="Group name"
            defaultValue={name}
            maxLength={60}
            onFocus={(event) => event.currentTarget.select()}
            onBlur={(event) => {
              renameIrgatGroup(groupId, event.currentTarget.value);
              setRenaming(false);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                event.currentTarget.value = name;
                setRenaming(false);
              }
            }}
            className="h-6 min-w-0 rounded-md border border-content/15 bg-transparent px-1.5 text-[13px] font-medium text-content outline-none focus:border-accent/50"
          />
        ) : (
          <h2 className="min-w-0 truncate text-[13px] font-medium text-content">
            <button
              type="button"
              title="Rename this group"
              onClick={() => setRenaming(true)}
              className="max-w-full truncate rounded px-0.5 text-left hover:bg-content/8"
            >
              {name}
            </button>
          </h2>
        )}
        <span className="shrink-0 text-[11.5px] text-content/45">
          {members.length} Irgats
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <div
            role="radiogroup"
            aria-label="Who replies"
            className="flex rounded-md bg-content/6 p-0.5"
          >
            {(
              [
                ["auto", "Best fit"],
                ["round", "All in order"],
                ["pick", "Pick or @mention"],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={mode === value}
                onClick={() =>
                  updateIrgatGroup(groupId, (group) => ({ ...group, mode: value }))
                }
                className={`h-5.5 rounded px-2 text-[11.5px] ${mode === value ? "bg-background-base text-content shadow-sm" : "text-content/55 hover:text-content"}`}
              >
                {label}
              </button>
            ))}
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={autoHandoff}
            title="When a reply @mentions another member, let that member answer once"
            onClick={() =>
              updateIrgatGroup(groupId, (group) => ({
                ...group,
                autoHandoff: !group.autoHandoff,
              }))
            }
            className={`h-6 rounded-md px-2 text-[11.5px] ${autoHandoff ? "bg-accent/12 text-content" : "text-content/55 hover:bg-content/8 hover:text-content"}`}
          >
            Follow-ups {autoHandoff ? "on" : "off"}
          </button>
          {hasMessages ? (
            clearing ? (
              <span className="flex items-center gap-0.5">
                <button
                  type="button"
                  data-confirm-clear
                  onClick={() => {
                    clearIrgatGroupMessages(groupId);
                    setClearing(false);
                  }}
                  className="h-6 rounded-md px-2 text-[11.5px] text-red-500 hover:bg-red-500/10"
                >
                  Clear everything said
                </button>
                <button
                  type="button"
                  onClick={() => setClearing(false)}
                  className="h-6 rounded-md px-2 text-[11.5px] text-content/55 hover:bg-content/8 hover:text-content"
                >
                  Keep
                </button>
              </span>
            ) : (
              <button
                type="button"
                data-clear-chat
                disabled={busy}
                title={busy ? "Wait for the replies to finish" : "Clear this group's chat"}
                onClick={() => setClearing(true)}
                className="h-6 rounded-md px-2 text-[11.5px] text-content/55 hover:bg-content/8 hover:text-content disabled:opacity-40"
              >
                Clear chat
              </button>
            )
          ) : null}
        </div>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        {members.map((member) => (
          <span
            key={member.id}
            data-group-member={member.id}
            title={member.role ?? member.name}
            className={`${CHIP} group/member border-content/10 bg-content/4 text-content/85`}
          >
            <IrgatRailMascot name={member.mascot} color={member.color} className="size-3.5 shrink-0" />
            {member.name}
            <button
              type="button"
              aria-label={`Remove ${member.name} from the group`}
              disabled={busy || members.length <= MIN_GROUP_MEMBERS}
              onClick={() => removeIrgatGroupMember(groupId, member.id)}
              className="-mr-1 grid size-4 place-items-center rounded-full text-content/45 hover:bg-content/10 hover:text-content disabled:hidden"
            >
              <X className="size-2.5" strokeWidth={2} />
            </button>
          </span>
        ))}
        <button
          type="button"
          aria-label="Add an Irgat to the group"
          title="Add an Irgat"
          onClick={(event) => setAdding(event.currentTarget)}
          className={`${CHIP} border-dashed border-content/20 text-content/55 hover:border-content/35 hover:text-content`}
        >
          <UserAdd className="size-3" strokeWidth={1.75} />
          Add
        </button>
        {adding ? (
          <Popover
            anchor={adding}
            side="bottom"
            align="start"
            width={240}
            onDismiss={() => setAdding(null)}
            role="menu"
            aria-label="Add an Irgat"
            className="p-1"
          >
            {candidates.length ? (
              candidates.map((irgat) => {
                const look = irgatLook(irgat);
                return (
                  <button
                    key={irgat.id}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      addIrgatGroupMember(groupId, irgat.id);
                      setAdding(null);
                    }}
                    className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] text-content hover:bg-content/8"
                  >
                    <IrgatRailMascot name={look.mascot} color={look.color} />
                    {look.name}
                  </button>
                );
              })
            ) : (
              <p className="px-2 py-2 text-[12px] text-content/55">
                Every Irgat is already in this room.
              </p>
            )}
          </Popover>
        ) : null}
      </div>
    </header>
  );
}

function GroupIntro({
  members,
  mode,
}: {
  members: readonly GroupMemberView[];
  mode: IrgatGroupMode;
}) {
  return (
    <div data-group-intro className="flex flex-col items-center gap-3 py-8 text-center">
      <GroupMascots members={members} size="size-8" />
      <div>
        <h3 className="text-[14px] font-medium text-content">Start the conversation</h3>
        <p className="mt-1 max-w-md text-[12.5px] leading-relaxed text-content/55">
          {MODE_INTRO[mode]}{" "}
          Type @ to address one member directly.
        </p>
      </div>
      <ul className="flex w-full max-w-md flex-col gap-1 text-left">
        {members.map((member, index) => (
          <li
            key={member.id}
            className="flex items-center gap-2 rounded-md bg-content/4 px-2.5 py-1.5"
          >
            <span className="w-4 shrink-0 text-[11px] tabular-nums text-content/40">
              {index + 1}
            </span>
            <IrgatRailMascot name={member.mascot} color={member.color} />
            <span className="shrink-0 text-[12.5px] font-medium text-content">
              {member.name}
            </span>
            <span className="min-w-0 flex-1 truncate text-[11.5px] text-content/45">
              {member.role ?? "No role in its SOUL.md yet"}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function SpeakerBadge({
  name,
  color,
  mascot,
  harness,
  model,
  at,
  extra,
}: {
  name: string;
  color: string;
  mascot?: string;
  harness?: IrgatGroupMessage["harness"];
  model?: string;
  at?: number;
  extra?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      {mascot ? (
        <IrgatRailMascot name={mascot} color={color} className="size-5 shrink-0" />
      ) : null}
      <span
        data-speaker={name}
        className="rounded px-1.5 py-0.5 text-[12px] font-semibold leading-none"
        style={{ color, backgroundColor: `color-mix(in srgb, ${color} 14%, transparent)` }}
      >
        {name}
      </span>
      {harness ? (
        <span
          data-model-pill
          className="inline-flex items-center gap-1 rounded-full bg-content/6 px-1.5 py-0.5 text-[10.5px] leading-none text-content/55"
        >
          <HarnessIcon harness={harness} className="size-3" />
          {modelName({ harness, model })}
        </span>
      ) : null}
      {at ? <span className="text-[10.5px] text-content/35">{clock(at)}</span> : null}
      {extra}
    </div>
  );
}

function GroupMessageRow({
  message,
  member,
  members,
  answered,
  repliedTo,
  onAsk,
  onRetry,
  onOpenFile,
  onOpenArtifact,
}: {
  message: IrgatGroupMessage;
  member?: GroupMemberView;
  members: readonly GroupMemberView[];
  /** Whether a member has spoken, or is lined up to, since this message. */
  answered: (irgatId: string) => boolean;
  repliedTo?: IrgatGroupMessage;
  onAsk: (irgatId: string, kind: "handoff" | "review") => void;
  onRetry?: () => void;
  onOpenFile?: OpenFileFn;
  onOpenArtifact?: Props["onOpenArtifact"];
}) {
  if (message.role === "user") {
    return (
      <div data-group-message="user" className="flex flex-col items-end gap-1">
        <div className="max-w-[80%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-content/8 px-3 py-2 text-[13px] leading-relaxed text-content">
          {message.text}
        </div>
        {message.attachments?.length ? (
          <div className="flex max-w-[80%] flex-wrap justify-end gap-1.5">
            {message.attachments.map((file) => (
              <AttachmentChip key={file.id} attachment={file} />
            ))}
          </div>
        ) : null}
        {message.route ? (
          <span data-group-route className="text-[10.5px] text-content/40">
            {message.route}
          </span>
        ) : null}
      </div>
    );
  }
  const name = member?.name ?? message.name ?? "A former member";
  const color = member?.color ?? message.color ?? "hsl(0 0% 60%)";
  const mascot = member?.mascot ?? message.mascot;
  if (message.passed) {
    return (
      <div
        data-group-message="passed"
        data-irgat-id={message.irgatId}
        title={message.passed}
        className="flex items-center gap-1.5 self-start pl-0.5 text-[11.5px] text-content/40"
      >
        {mascot ? <IrgatRailMascot name={mascot} color={color} className="size-3.5 shrink-0" /> : null}
        <span>
          <span className="font-medium text-content/55">{name}</span> stayed quiet · {message.passed}
        </span>
      </div>
    );
  }
  if (message.role === "notice") {
    return (
      <div
        data-group-message="notice"
        role="alert"
        className="flex flex-wrap items-center gap-2 self-start rounded-lg border border-red-400/25 bg-red-400/6 px-3 py-1.5 text-[12px] text-content/75"
      >
        <span>
          <strong className="font-medium">{name}</strong> could not reply:{" "}
          {message.error ?? "the turn did not finish."}
        </span>
        {onRetry ? (
          <button
            type="button"
            onClick={onRetry}
            className="rounded px-1.5 py-0.5 text-[11.5px] font-medium text-content hover:bg-content/8"
          >
            Retry
          </button>
        ) : null}
      </div>
    );
  }
  const others = members.filter((entry) => entry.id !== message.irgatId);
  const handoffs = (message.handoffs ?? []).flatMap((id) => {
    const target = members.find((entry) => entry.id === id);
    return target && !answered(id) ? [target] : [];
  });
  return (
    <div data-group-message="irgat" data-irgat-id={message.irgatId} className="group/message flex flex-col gap-1.5">
      <SpeakerBadge
        name={name}
        color={color}
        mascot={mascot}
        harness={message.harness}
        model={message.model}
        at={message.at}
        extra={
          message.trigger && repliedTo ? (
            <span className="inline-flex items-center gap-0.5 text-[11px] text-content/45">
              <CornerDownRight className="size-3" strokeWidth={1.75} />
              {message.trigger.kind === "review" ? "reviewing" : "answering"}{" "}
              {repliedTo.role === "user" ? "you" : `@${mentionHandle(repliedTo.name ?? "member")}`}
            </span>
          ) : null
        }
      />
      <div className="pl-6.5">
        {message.reaction ? (
          <p className="text-[13px] text-content/65">Reacted {message.reaction}</p>
        ) : (
          <AgentMarkdown text={message.text} onOpenFile={onOpenFile} localMedia />
        )}
        {message.error ? (
          <p className="mt-1 text-[11px] text-content/45">{message.error}</p>
        ) : null}
        {message.activity ? (
          <p data-group-activity className="mt-1 text-[11px] text-content/40">
            {message.activity}
          </p>
        ) : null}
        {message.artifactCards?.length ? (
          <div data-artifact-results className="mt-2 flex flex-col gap-2">
            {message.artifactCards.map((card) => (
              <ArtifactCard
                key={card.id}
                card={card}
                onOpen={
                  onOpenArtifact && message.irgatId
                    ? (id) => onOpenArtifact(message.irgatId!, id)
                    : undefined
                }
              />
            ))}
          </div>
        ) : null}
        {message.irgatCards?.length ? (
          <div className="-mx-4">
            <IrgatChatCards
              cards={message.irgatCards}
              turnId={message.id}
              irgatId={message.irgatId}
            />
          </div>
        ) : null}
        <div className="mt-1.5 flex flex-wrap items-center gap-1">
          {handoffs.map((target) => (
            <button
              key={target.id}
              type="button"
              data-let-reply={target.id}
              onClick={() => onAsk(target.id, "handoff")}
              className={`${CHIP} border-accent/35 bg-accent/8 text-content hover:bg-accent/15`}
            >
              Let @{mentionHandle(target.name)} reply
            </button>
          ))}
          {others.length ? (
            <span className="flex flex-wrap items-center gap-1 opacity-0 transition-opacity group-hover/message:opacity-100 group-focus-within/message:opacity-100">
              {others.map((target) => (
                <button
                  key={target.id}
                  type="button"
                  data-ask-review={target.id}
                  title={`Ask ${target.name} to review and respond to this`}
                  onClick={() => onAsk(target.id, "review")}
                  className={`${CHIP} border-content/12 text-content/60 hover:border-content/25 hover:text-content`}
                >
                  Ask @{mentionHandle(target.name)} to review
                </button>
              ))}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * Why the room has stopped moving, above the composer: the speaker waits on
 * the user, or has gone quiet. Replies after it wait too.
 */
export function GroupStatusBar({
  hold,
  member,
  seat,
  waiting,
  onJump,
  onRetry,
  onSkip,
}: {
  hold: GroupHold;
  member?: GroupMemberView;
  seat?: Pick<Session, "blocks">;
  waiting: number;
  onJump: () => void;
  onRetry: () => void;
  onSkip: () => void;
}) {
  const name = member?.name ?? "A member";
  const held =
    waiting > 0
      ? ` ${waiting === 1 ? "One reply waits" : `${waiting} replies wait`} behind it.`
      : "";
  const button =
    "inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-[12px]";
  if (hold.kind === "blocked") {
    const tool = seat?.blocks.find(
      (block) => block.approval && block.approval.decided == null,
    )?.tool?.title;
    const question = hold.reason === "question";
    return (
      <div
        role="status"
        data-group-status="blocked"
        data-group-blocked-by={hold.reason}
        className="mx-auto flex w-full max-w-4xl flex-wrap items-center gap-2 px-3 pb-1.5 text-[12px] text-content/75"
      >
        <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
          {question ? (
            <CircleHelp className="size-3.5 shrink-0 text-amber-500" strokeWidth={1.75} />
          ) : (
            <Shield className="size-3.5 shrink-0 text-amber-500" strokeWidth={1.75} />
          )}
          <span className="min-w-0">
            <strong className="font-medium">{name}</strong>
            {question
              ? " asked you a question."
              : ` is waiting for your approval${tool ? ` to ${tool}` : ""}.`}
            {held}
          </span>
        </span>
        <button
          type="button"
          data-group-status-action="jump"
          onClick={onJump}
          className={`${button} primary-action`}
        >
          {question ? "Answer" : "Review"}
        </button>
      </div>
    );
  }
  return (
    <div
      role="status"
      data-group-status="stalled"
      className="mx-auto flex w-full max-w-4xl flex-wrap items-center gap-2 px-3 pb-1.5 text-[12px] text-content/75"
    >
      <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
        <Clock className="size-3.5 shrink-0 text-orange-400" strokeWidth={1.75} />
        <span className="min-w-0">
          <strong className="font-medium">{name}</strong> has shown no progress
          since {clock(hold.since)}.{held}
        </span>
      </span>
      <button
        type="button"
        data-group-status-action="retry"
        onClick={onRetry}
        className={`${button} primary-action`}
      >
        <RotateCcw className="size-3" strokeWidth={2} />
        Retry
      </button>
      <button
        type="button"
        data-group-status-action="skip"
        onClick={onSkip}
        className={`${button} text-content/65 hover:bg-content/8 hover:text-content`}
      >
        Skip
      </button>
    </div>
  );
}

function LiveReply({
  member,
  seat,
  text,
  queue,
  onStop,
  onApproval,
  onQuestionReply,
  onQuestionInteraction,
  onOpenFile,
}: {
  member?: GroupMemberView;
  seat?: Session;
  text: string;
  queue: readonly GroupMemberView[];
  onStop: () => void;
  onApproval?: Props["onApproval"];
  onQuestionReply?: Props["onQuestionReply"];
  onQuestionInteraction?: Props["onQuestionInteraction"];
  onOpenFile?: OpenFileFn;
}) {
  const state = seat ? irgatState(seat) : undefined;
  const activity = state?.activity ?? "Getting ready";
  const approvals = seat
    ? seat.blocks.filter((block) => block.approval && !block.approval.decided)
    : [];
  const name = member?.name ?? "A member";
  const color = member?.color ?? "hsl(0 0% 60%)";
  return (
    <div data-group-live className="flex flex-col gap-1.5">
      <SpeakerBadge
        name={name}
        color={color}
        mascot={member?.mascot}
        harness={seat?.harness}
        model={seat?.model}
        extra={
          <button
            type="button"
            onClick={onStop}
            className="ml-1 inline-flex h-5 items-center gap-1 rounded-md px-1.5 text-[11px] text-content/60 hover:bg-content/8 hover:text-content"
          >
            <Square className="size-2.5" strokeWidth={2} />
            Stop
          </button>
        }
      />
      <div className="pl-6.5">
        {text ? (
          <AgentMarkdown text={text} streaming onOpenFile={onOpenFile} />
        ) : null}
        {/* What it is doing stays in view after its first words arrive. */}
        {!approvals.length && !seat?.pendingQuestion ? (
          <Shimmer
            as="p"
            duration={1.4}
            className={`text-[12.5px] text-content/55 ${text ? "mt-1" : ""}`}
          >
            {`${activity}…`}
          </Shimmer>
        ) : null}
        {approvals.map((block) => {
          const brief = seat ? sessionApprovalBrief(seat, block) : undefined;
          return (
          <div
            key={block.id}
            data-group-approval
            data-risk={brief?.risk}
            className={`mt-2 flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-[12.5px] ${brief?.risk === "high" ? "border-red-400/40 bg-red-400/6" : "border-accent/30 bg-accent/6"}`}
          >
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span>
                {name} asks to{" "}
                {brief?.what ?? block.tool?.title ?? (block.text || "continue")}
              </span>
              {brief ? (
                <span className="text-[11.5px] text-content/60">
                  {brief.impact} {brief.undo}
                </span>
              ) : null}
              {brief?.technical ? (
                <code className="mt-0.5 block max-h-24 overflow-auto whitespace-pre-wrap break-all rounded bg-content/6 px-1.5 py-1 font-mono text-[11px] text-content/75">
                  {brief.technical}
                </code>
              ) : null}
            </span>
            <button
              type="button"
              onClick={() => onApproval?.(seat!.id, block.approval!.requestId, "allow")}
              className="primary-action rounded-md px-2 py-1 text-[12px]"
            >
              Allow
            </button>
            <button
              type="button"
              onClick={() => onApproval?.(seat!.id, block.approval!.requestId, "deny")}
              className="rounded-md px-2 py-1 text-[12px] text-content/70 hover:bg-content/8"
            >
              Deny
            </button>
          </div>
          );
        })}
        {seat?.pendingQuestion ? (
          <div
            data-group-question
            className="mt-2 rounded-lg border border-accent/30 bg-accent/6 px-3 py-2 text-[12.5px]"
          >
            <QuestionForm
              prompt={seat.pendingQuestion}
              onReply={(requestId, reply) =>
                onQuestionReply?.(seat.id, requestId, reply)
              }
              onInteraction={(requestId) =>
                onQuestionInteraction?.(seat.id, requestId)
              }
            />
          </div>
        ) : null}
        {queue.length ? (
          <p className="mt-1.5 text-[11.5px] text-content/45">
            Up next: {queue.map((entry) => `@${mentionHandle(entry.name)}`).join(", ")}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function ReplyChips({
  members,
  mode,
  picked,
  mentioned,
  onToggle,
}: {
  members: readonly GroupMemberView[];
  mode: IrgatGroupMode;
  picked: readonly string[];
  mentioned: readonly string[];
  onToggle: (id: string) => void;
}) {
  const label = mentioned.length
    ? "Only mentioned reply:"
    : mode === "round"
      ? "Replying, in order:"
      : mode === "auto" && !picked.length
        ? "Best fit replies, or pick:"
        : "Pick who replies:";
  return (
    <div
      data-reply-chips
      className="mx-auto flex w-full max-w-4xl flex-wrap items-center gap-1 px-3 pb-1.5"
    >
      <span className="mr-0.5 text-[11.5px] text-content/45">{label}</span>
      {members.map((member) => {
        const on = mentioned.length
          ? mentioned.includes(member.id)
          : picked.includes(member.id);
        const order = mentioned.length
          ? mentioned.indexOf(member.id)
          : members.filter((entry) => picked.includes(entry.id)).indexOf(member);
        return (
          <button
            key={member.id}
            type="button"
            aria-pressed={on}
            disabled={mentioned.length > 0}
            data-reply-chip={member.id}
            onClick={() => onToggle(member.id)}
            className={`${CHIP} ${on ? "border-content/25 bg-content/8 text-content" : "border-content/10 text-content/40 hover:text-content/70"} disabled:cursor-default`}
          >
            <IrgatRailMascot name={member.mascot} color={member.color} className="size-3.5 shrink-0" />
            {member.name}
            {on && order >= 0 ? (
              <span className="text-[10px] tabular-nums text-content/45">{order + 1}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
