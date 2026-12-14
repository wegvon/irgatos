import { useState } from "react";
import type { FleetRequest } from "../../../fleet/model/fleet";
import {
  DEPLOY_TARGET_LABELS,
  type DeployRequest,
} from "../../../connections/model/deployRequest";
import type { WebBlock } from "../../model/protocol";
import type { UserQuestion } from "../../../sessions/model/userQuestion";
import { write } from "../client";
import { runsAnyScript } from "../../../secrets/model/interpreters";
import {
  decisionUrgency,
  urgencyLine,
} from "../../../notifications/model/decisionUrgency";
import { Spinner, primaryButton, secondaryButton, useAction } from "./parts";
import { Check, CheckCheck, X } from "../../../../shared/ui/icons";
import { allowAllChoice } from "../../../irgats/model/irgatHabits";

type Props = { sessionId: string; request: FleetRequest };

/** Allow or deny, or answer a question, right where the request shows. */
export function RequestBody({ sessionId, request }: Props) {
  return (
    <div className="flex flex-col gap-2">
      <RequestUrgency request={request} />
      {request.kind === "approval" ? (
        <Approval sessionId={sessionId} request={request} />
      ) : (
        <QuestionForm sessionId={sessionId} request={request} />
      )}
    </div>
  );
}

/** Whether the agent waits for this answer, and until when, as on the Mac. */
function RequestUrgency({ request }: { request: FleetRequest }) {
  const urgency = decisionUrgency(
    request.kind,
    request.kind === "question" ? request.prompt : undefined,
  );
  return (
    <div
      data-request-urgency={urgency.blocking ? "blocking" : "optional"}
      className={`text-[13px] font-medium ${urgency.blocking ? "text-amber-500" : "text-(--ink-2)"}`}
    >
      {urgencyLine(urgency)}
    </div>
  );
}

function Approval({
  sessionId,
  request,
}: {
  sessionId: string;
  request: Extract<FleetRequest, { kind: "approval" }>;
}) {
  const { busy, run } = useAction();
  // A habit's or task's hidden run: trusting it is not trusting this chat.
  const hidden = request.irgatHabit ? allowAllChoice(request.irgatHabit.id) : undefined;
  const decide = (decision: "allow" | "deny" | "allowAll") =>
    run(
      decision,
      () =>
        write("approval", {
          sessionId,
          requestId: request.requestId,
          decision,
        }),
      decision === "allow"
        ? "Allowed"
        : decision === "deny"
          ? "Denied"
          : hidden
            ? "Allowed. This run won't ask again"
            : "Allowed. This chat won't ask again",
    );
  return (
    <div className="flex flex-col gap-3">
      <div className="text-[15px] leading-snug">
        <span className="text-(--ink-2)">Wants to </span>
        <span className="font-semibold text-(--ink)">
          {lowerFirst(request.brief?.what ?? request.label)}
        </span>
      </div>
      {request.brief ? (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[13.5px] leading-snug text-(--ink-2)">
          {request.brief.why ? (
            <>
              <dt className="text-(--ink-3)">Why</dt>
              <dd className="italic">{request.brief.why}</dd>
            </>
          ) : null}
          <dt className="text-(--ink-3)">Effect</dt>
          <dd>{request.brief.impact}</dd>
          <dt className="text-(--ink-3)">Undo</dt>
          <dd className={request.brief.reversible === "no" ? "text-rose-500" : ""}>
            {request.brief.undo}
          </dd>
        </dl>
      ) : null}
      {request.detail && request.brief ? (
        <details className="text-[13px] text-(--ink-3)">
          <summary className="cursor-pointer select-none">Technical details</summary>
          <pre className="web-selectable mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-[16px] bg-content/6 px-3.5 py-3 font-mono text-[13px] leading-relaxed text-(--ink) shadow-[inset_0_0_0_1px_var(--hairline)]">
            {request.detail}
          </pre>
        </details>
      ) : request.detail ? (
        <pre className="web-selectable max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-[16px] bg-content/6 px-3.5 py-3 font-mono text-[13px] leading-relaxed text-(--ink) shadow-[inset_0_0_0_1px_var(--hairline)]">
          {request.detail}
        </pre>
      ) : null}
      <div className="grid grid-cols-2 gap-2">
        <button
          className={secondaryButton}
          disabled={busy !== null}
          onClick={() => void decide("deny")}
        >
          {busy === "deny" ? <Spinner /> : <X className="size-4" />}
          Deny
        </button>
        <button
          className={primaryButton}
          disabled={busy !== null}
          onClick={() => void decide("allow")}
        >
          {busy === "allow" ? <Spinner /> : <Check className="size-4" />}
          Allow
        </button>
      </div>
      <button
        className={`${secondaryButton} w-full`}
        disabled={busy !== null}
        title={hidden?.title}
        onClick={() => void decide("allowAll")}
      >
        {busy === "allowAll" ? <Spinner /> : <CheckCheck className="size-4" />}
        {hidden?.label ?? "Allow all in this chat"}
      </button>
    </div>
  );
}

/** A vault value set to "ask": allow it once, for the chat, or deny it. */
export function SecretApprovalBody({
  sessionId,
  block,
}: {
  sessionId: string;
  block: WebBlock;
}) {
  const { busy, run } = useAction();
  const approval = block.secretApproval!;
  const answer = (state: "once" | "chat" | "always" | "deny") =>
    run(
      state,
      () => write("secretApproval", { sessionId, blockId: block.id, answer: state }),
      state === "deny" ? "Denied" : "Allowed",
    );
  const command = approval.action === "tools.run";
  if (approval.state !== "pending")
    return (
      <div className="self-center px-6 text-center text-[13px] text-(--ink-3)">
        {command ? approval.target : approval.label}{" "}
        {approval.state === "deny"
          ? "not allowed"
          : approval.state === "always"
            ? `allowed for ${approval.program} from now on`
            : approval.state === "chat"
              ? "allowed for this chat"
              : "allowed once"}
      </div>
    );
  return (
    <div className="attention flex flex-col gap-3 rounded-[24px] bg-(--raised) p-4">
      {command ? (
        <>
          <div className="text-[15px] leading-snug">
            <span className="text-(--ink-2)">Wants to run a </span>
            <span className="font-semibold text-(--ink)">{approval.label}</span>
            <span className="text-(--ink-2)"> change</span>
          </div>
          <pre className="whitespace-pre-wrap break-all rounded-[12px] bg-(--sunken,rgba(0,0,0,0.05)) px-3 py-2 font-mono text-[12px] text-(--ink)">
            {approval.target}
          </pre>
          <div className="text-[13px] text-(--ink-3)">
            Runs on your Mac with your own sign-in and can change your Cloudflare account.
          </div>
        </>
      ) : approval.program ? (
        <>
          <div className="text-[15px] leading-snug">
            <span className="text-(--ink-2)">Wants to give </span>
            <span className="font-semibold text-(--ink)">{approval.label}</span>
            <span className="text-(--ink-2)"> to </span>
            <span className="font-semibold text-(--ink)">{approval.program}</span>
          </div>
          <pre className="whitespace-pre-wrap break-all rounded-[12px] bg-(--sunken,rgba(0,0,0,0.05)) px-3 py-2 font-mono text-[12px] text-(--ink)">
            {approval.target}
          </pre>
          <div className="text-[13px] text-(--ink-3)">
            Runs on your Mac. The agent never sees the value.
          </div>
        </>
      ) : (
        <>
          <div className="text-[15px] leading-snug">
            <span className="text-(--ink-2)">Wants to use </span>
            <span className="font-semibold text-(--ink)">{approval.label}</span>
            {approval.target ? (
              <span className="text-(--ink-2)"> for {approval.target}</span>
            ) : null}
          </div>
          <div className="text-[13px] text-(--ink-3)">
            From your vault. The agent never sees the value.
            {approval.target.startsWith("http://")
              ? " Plain http: it crosses your network unencrypted."
              : ""}
          </div>
        </>
      )}
      <div className="grid grid-cols-2 gap-2">
        <button
          className={secondaryButton}
          disabled={busy !== null}
          onClick={() => void answer("deny")}
        >
          {busy === "deny" ? <Spinner /> : <X className="size-4" />}
          Deny
        </button>
        <button
          className={primaryButton}
          disabled={busy !== null}
          onClick={() => void answer("once")}
        >
          {busy === "once" ? <Spinner /> : <Check className="size-4" />}
          Allow once
        </button>
        <button
          className={`${secondaryButton} col-span-2`}
          disabled={busy !== null}
          onClick={() => void answer("chat")}
        >
          {busy === "chat" ? <Spinner /> : null}
          Allow in this chat
        </button>
        {approval.program && !runsAnyScript(approval.program) ? (
          <button
            className={`${secondaryButton} col-span-2`}
            disabled={busy !== null}
            onClick={() => void answer("always")}
          >
            {busy === "always" ? <Spinner /> : null}
            Always allow {approval.program}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function lowerFirst(label: string) {
  return /^[A-Z][a-z]/.test(label)
    ? label[0]!.toLowerCase() + label.slice(1)
    : label;
}

function QuestionForm({
  sessionId,
  request,
}: {
  sessionId: string;
  request: Extract<FleetRequest, { kind: "question" }>;
}) {
  const questions = request.prompt.questions;
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const [custom, setCustom] = useState<Record<string, string>>({});
  const { busy, run } = useAction();
  const complete = questions.every(
    (question) =>
      (answers[question.id]?.length ?? 0) > 0 || !!custom[question.id]?.trim(),
  );

  const toggle = (question: UserQuestion, option: string) =>
    setAnswers((current) => {
      const selected = current[question.id] ?? [];
      const next = question.multiSelect
        ? selected.includes(option)
          ? selected.filter((id) => id !== option)
          : [...selected, option]
        : selected[0] === option
          ? []
          : [option];
      return { ...current, [question.id]: next };
    });

  const send = (skip: boolean) =>
    run(
      skip ? "skip" : "send",
      () =>
        write("answer", {
          sessionId,
          requestId: request.requestId,
          ...(skip ? { skip: true } : { answers, custom }),
        }),
      skip ? "Skipped" : "Answer sent",
    );

  return (
    <div className="flex flex-col gap-4">
      {questions.map((question) => (
        <fieldset key={question.id} className="flex flex-col gap-2">
          <legend className="mb-2 text-[16px] font-semibold leading-snug text-(--ink)">
            {question.prompt}
          </legend>
          {question.options.map((option) => {
            const on = answers[question.id]?.includes(option.id) ?? false;
            return (
              <button
                key={option.id}
                type="button"
                role={question.multiSelect ? "checkbox" : "radio"}
                aria-checked={on}
                onClick={() => toggle(question, option.id)}
                className={`web-press flex min-h-12 items-start gap-3 rounded-[18px] px-3.5 py-3 text-left ${
                  on
                    ? "bg-(--accent)/12 shadow-[inset_0_0_0_1.5px_var(--accent)]"
                    : "bg-content/6 shadow-[inset_0_0_0_1px_var(--hairline)]"
                }`}
              >
                <span
                  className={`mt-0.5 flex size-5 shrink-0 items-center justify-center border-[1.5px] ${
                    question.multiSelect ? "rounded-md" : "rounded-full"
                  } ${on ? "border-(--accent) bg-(--accent) text-on-accent" : "border-(--ink-3)"}`}
                >
                  {on ? <Check className="size-3.5" strokeWidth={2.5} /> : null}
                </span>
                <span className="min-w-0">
                  <span className="block text-[15px] font-medium text-(--ink)">
                    {option.label}
                  </span>
                  {option.description ? (
                    <span className="mt-0.5 block text-[13px] leading-snug text-(--ink-2)">
                      {option.description}
                    </span>
                  ) : null}
                </span>
              </button>
            );
          })}
          {question.allowCustom ? (
            <input
              className="web-field h-12 rounded-full bg-content/6 px-4 shadow-[inset_0_0_0_1px_var(--hairline)] outline-none focus:shadow-[inset_0_0_0_1.5px_var(--accent)]"
              placeholder="Or write your own answer"
              value={custom[question.id] ?? ""}
              onChange={(event) =>
                setCustom((current) => ({
                  ...current,
                  [question.id]: event.target.value,
                }))
              }
            />
          ) : null}
        </fieldset>
      ))}
      <div className="grid grid-cols-[auto_1fr] gap-2">
        <button
          className={secondaryButton}
          disabled={busy !== null}
          onClick={() => void send(true)}
        >
          {busy === "skip" ? <Spinner /> : null}
          Skip
        </button>
        <button
          className={primaryButton}
          disabled={busy !== null || !complete}
          onClick={() => void send(false)}
        >
          {busy === "send" ? <Spinner /> : null}
          Send answer
        </button>
      </div>
    </div>
  );
}

/** A remote agent's Mac deploy request: one tap runs the Mac's saved command. */
export function DeployRequestBody({
  sessionId,
  request,
}: {
  sessionId: string;
  request: DeployRequest;
}) {
  const { busy, run } = useAction();
  const decide = (decision: "deploy" | "deny") =>
    run(
      decision,
      () => write("deploy", { sessionId, requestId: request.id, decision }),
      decision === "deploy" ? "Deploying on the Mac" : "Denied",
    );
  return (
    <div className="flex flex-col gap-3">
      <div className="text-[15px] leading-snug">
        <span className="text-(--ink-2)">Wants a </span>
        <span className="font-semibold text-(--ink)">
          {DEPLOY_TARGET_LABELS[request.target].toLowerCase()} deploy
        </span>
        <span className="text-(--ink-2)">
          {" "}
          of {request.branch ?? "a detached commit"} @ {request.commit?.slice(0, 7) ?? "?"}
        </span>
      </div>
      {request.note ? <div className="text-[13.5px] italic text-(--ink-2)">“{request.note}”</div> : null}
      <div className="grid grid-cols-2 gap-2">
        <button className={secondaryButton} disabled={busy !== null} onClick={() => void decide("deny")}>
          {busy === "deny" ? <Spinner /> : <X className="size-4" />}
          Deny
        </button>
        <button className={primaryButton} disabled={busy !== null} onClick={() => void decide("deploy")}>
          {busy === "deploy" ? <Spinner /> : <Check className="size-4" />}
          Deploy on Mac
        </button>
      </div>
    </div>
  );
}
