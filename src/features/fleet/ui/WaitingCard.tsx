import { useEffect, useRef, useState } from "react";
import { stepLabels } from "../../sessions/model/agentRunCard";
import { sessionWorkCwd, type Block, type Session } from "../../sessions/model/session";
import type { UserQuestionReply } from "../../sessions/model/userQuestion";
import { isThinkingBlock } from "../../sessions/model/transcriptActivity";
import { QuestionForm } from "../../sessions/ui/QuestionForm";
import type { FleetRequest } from "../model/fleet";
import { allowAllChoice } from "../../irgats/model/irgatHabits";
import { spanText } from "../model/shift";

/**
 * Home's "Waiting on you": one request at a time, with what the agent did to
 * get here and what each answer leads to, answerable where it stands. J/K
 * move between requests; A allows and D denies an approval.
 */

export type WaitingItem = {
  key: string;
  session: Session;
  request: FleetRequest;
  who: string;
  project: string;
  since?: number;
};

const UNDO_TONE = {
  none: "bg-emerald-400",
  yes: "bg-emerald-400",
  partly: "bg-amber-400",
  unknown: "bg-amber-400",
  no: "bg-rose-400",
} as const;

/** The last few things the agent did in this turn before it asked. */
export function stepsBefore(session: Session, request: FleetRequest, max = 3): string[] {
  const blocks = session.blocks;
  let end = blocks.length;
  if (request.kind === "approval") {
    const at = blocks.findIndex((block) => block.approval?.requestId === request.requestId);
    if (at >= 0) end = at;
  }
  const cwd = sessionWorkCwd(session);
  const steps: string[] = [];
  for (let index = end - 1; index >= 0 && steps.length < max; index--) {
    const block: Block = blocks[index];
    if (block.role === "user" && !block.draft) break;
    if (block.role !== "tool" || !block.tool || block.approval || isThinkingBlock(block)) continue;
    if (/AskUserQuestion|ask_question|request_user_input/.test(block.tool.title || block.text || "")) continue;
    steps.push(stepLabels(block, cwd).past);
  }
  return steps.reverse();
}

function clock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

export function WaitingCard({
  items,
  now,
  onOpenSession,
  onApproval,
  onQuestionReply,
  onQuestionInteraction,
}: {
  items: readonly WaitingItem[];
  now: number;
  onOpenSession: (sessionId: string) => void;
  onApproval?: (
    sessionId: string,
    requestId: number,
    decision: "allow" | "deny" | "allowAll",
  ) => void;
  onQuestionReply?: (sessionId: string, requestId: number, reply: UserQuestionReply) => void;
  onQuestionInteraction?: (sessionId: string, requestId: number) => void;
}) {
  const [focusKey, setFocusKey] = useState<string>();
  const index = Math.max(0, items.findIndex((item) => item.key === focusKey));
  const item = items[index];
  const root = useRef<HTMLElement>(null);

  const answer = (decision: "allow" | "deny" | "allowAll") => {
    if (!item || item.request.kind !== "approval" || !onApproval) return;
    // Stay on the same spot: the next request slides into it.
    setFocusKey(items[index + 1]?.key ?? items[index - 1]?.key);
    onApproval(item.session.id, item.request.requestId, decision);
    // The pressed button goes away with the request: keep the keys on Home.
    root.current?.closest<HTMLElement>("[data-fleet-home]")?.focus({ preventScroll: true });
  };

  useEffect(() => {
    const home = root.current?.closest<HTMLElement>("[data-fleet-home]");
    if (home && (document.activeElement === document.body || document.activeElement == null)) {
      home.focus({ preventScroll: true });
    }
  }, []);

  useEffect(() => {
    const home = root.current?.closest<HTMLElement>("[data-fleet-home]");
    if (!home) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
      if (isTyping(event.target)) return;
      // Only while the user is on Home: a stray key elsewhere never answers.
      if (!(event.target instanceof Node) || !home.contains(event.target)) return;
      const key = event.key.toLowerCase();
      if (key === "j" || key === "k") {
        const next = items[Math.min(items.length - 1, Math.max(0, index + (key === "j" ? 1 : -1)))];
        if (next) setFocusKey(next.key);
      } else if (key === "a") answer("allow");
      else if (key === "d") answer("deny");
      else return;
      event.preventDefault();
    };
    home.addEventListener("keydown", onKey);
    return () => home.removeEventListener("keydown", onKey);
  });

  if (!item) return null;
  const { request, session } = item;
  const steps = stepsBefore(session, request);
  const brief = request.kind === "approval" ? request.brief : undefined;
  const title =
    request.kind === "approval"
      ? brief?.what ?? request.label
      : request.prompt.title ?? request.prompt.questions[0]?.prompt ?? "A question for you";
  const others = items.filter((other) => other.key !== item.key);

  return (
    <section ref={root} data-home-waiting className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h2 className="text-[11px] font-medium uppercase tracking-wide text-content/45">
          Waiting on you · {items.length}
        </h2>
        {items.length > 1 ? (
          <span className="ml-auto flex gap-1 text-[10px] text-content/40">
            <kbd className="rounded border border-content/15 px-1">J</kbd>
            <kbd className="rounded border border-content/15 px-1">K</kbd>
          </span>
        ) : null}
      </div>
      <article
        data-waiting-card={request.kind}
        className="flex flex-col gap-2.5 rounded-lg border border-content/12 bg-content/[0.02] p-3"
      >
        <header className="flex items-center gap-2 text-[11.5px] text-content/55">
          <strong className="truncate font-mono font-medium text-content/80">{item.who}</strong>
          <span className="truncate">· {item.project}</span>
          {item.since != null ? <span className="shrink-0">· {clock(item.since)}</span> : null}
          <span className="ml-auto shrink-0 rounded bg-amber-400/15 px-1.5 py-0.5 text-[10.5px] text-amber-400">
            {item.since != null ? `Needs you · ${spanText(now - item.since)}` : "Needs you"}
          </span>
        </header>
        <h3 className="text-[15px] font-medium leading-snug text-content">{title}</h3>
        {brief?.why ? <p className="-mt-1 text-[12px] italic text-content/60">{brief.why}</p> : null}
        {steps.length ? (
          <div className="flex flex-col gap-1 rounded-md bg-content/5 px-2.5 py-2">
            <span className="text-[10.5px] text-content/45">What it did</span>
            {steps.map((step, at) => (
              <span key={at} className="truncate font-mono text-[11.5px] text-content/75">
                {step}
              </span>
            ))}
          </div>
        ) : null}
        {request.kind === "approval" ? (
          <>
            <dl className="flex flex-col gap-1 text-[12px] leading-[1.45] text-content/75">
              <div>
                <dt className="inline font-medium text-content/90">If you allow: </dt>
                <dd className="inline">{brief ? brief.impact : `${item.who} goes on: ${request.label}.`}</dd>
              </div>
              <div>
                <dt className="inline font-medium text-content/90">If you deny: </dt>
                <dd className="inline">{item.who} is told no and looks for another way. Nothing changes.</dd>
              </div>
              {brief ? (
                <div className="flex items-center gap-1.5 text-content/55">
                  <span aria-hidden className={`size-1.5 rounded-full ${UNDO_TONE[brief.reversible]}`} />
                  {brief.undo}
                </div>
              ) : null}
            </dl>
            {brief?.technical ?? request.detail ? (
              <details className="text-[11px] text-content/45">
                <summary className="cursor-pointer hover:text-content/70">Technical details</summary>
                <code className="mt-1 block max-h-24 overflow-auto whitespace-pre-wrap break-all rounded-md bg-content/5 px-2 py-1 font-mono text-[11px] text-content/70 select-text">
                  {brief?.technical ?? request.detail}
                </code>
              </details>
            ) : null}
            <div className="flex gap-2">
              {onApproval ? (
                <>
                  <button
                    type="button"
                    onClick={() => answer("allow")}
                    className="flex flex-1 items-center justify-center gap-2 rounded-md bg-content px-3 py-1.5 text-[12.5px] font-medium text-background-base hover:bg-content/85"
                  >
                    Allow <kbd className="rounded bg-background-base/20 px-1 text-[10px]">A</kbd>
                  </button>
                  {request.kind === "approval" && request.irgatHabit ? (
                    <button
                      type="button"
                      title={allowAllChoice(request.irgatHabit.id).title}
                      onClick={() => answer("allowAll")}
                      className="flex flex-1 items-center justify-center rounded-md border border-content/15 px-3 py-1.5 text-[12.5px] text-content hover:bg-content/8"
                    >
                      {allowAllChoice(request.irgatHabit.id).label}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => answer("deny")}
                    className="flex flex-1 items-center justify-center gap-2 rounded-md border border-content/15 px-3 py-1.5 text-[12.5px] text-content/80 hover:bg-content/8"
                  >
                    Deny <kbd className="rounded border border-content/15 px-1 text-[10px]">D</kbd>
                  </button>
                </>
              ) : null}
              <button
                type="button"
                onClick={() => onOpenSession(session.id)}
                className="rounded-md px-3 py-1.5 text-[12px] text-content/55 hover:bg-content/8 hover:text-content"
              >
                Open chat
              </button>
            </div>
          </>
        ) : (
          <>
            {onQuestionReply ? (
              <QuestionForm
                prompt={request.prompt}
                onReply={(requestId, reply) => onQuestionReply(session.id, requestId, reply)}
                onInteraction={
                  onQuestionInteraction ? (requestId) => onQuestionInteraction(session.id, requestId) : undefined
                }
              />
            ) : null}
            <button
              type="button"
              onClick={() => onOpenSession(session.id)}
              className="self-start rounded-md px-2 py-1 text-[12px] text-content/55 hover:bg-content/8 hover:text-content"
            >
              Open chat
            </button>
          </>
        )}
      </article>
      {others.length ? (
        <div className="flex flex-col">
          {others.slice(0, 6).map((other) => (
            <button
              key={other.key}
              type="button"
              onClick={() => setFocusKey(other.key)}
              className="flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] hover:bg-content/6"
            >
              <strong className="shrink-0 font-medium text-content/85">{other.who}</strong>
              <span className="truncate text-content/60">
                {other.request.kind === "approval"
                  ? `wants to ${other.request.brief?.what.toLowerCase() ?? other.request.label}`
                  : other.request.prompt.title ?? other.request.prompt.questions[0]?.prompt ?? "asks something"}
              </span>
              {other.since != null ? (
                <span className="ml-auto shrink-0 text-[11px] text-content/40">{clock(other.since)}</span>
              ) : null}
            </button>
          ))}
          {others.length > 6 ? (
            <span className="px-2 text-[11px] text-content/40">{others.length - 6} more waiting</span>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
