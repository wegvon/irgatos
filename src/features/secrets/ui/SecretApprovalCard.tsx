import { useState } from "react";
import { Lock } from "../../../shared/ui/icons";
import {
  SECRET_KIND_LABEL,
  isCommandApproval,
  isProgramApproval,
  settleSecretApproval,
  type SecretApproval,
  type SecretApprovalAnswerState,
} from "../model/secrets";

const ANSWERED: Record<Exclude<SecretApproval["state"], "pending">, string> = {
  once: "allowed once",
  chat: "allowed for this chat",
  always: "allowed from now on",
  deny: "not allowed",
};

/**
 * An agent wants a vault value the user set to "Ask each time". The user
 * allows it once, for the rest of the chat, or not at all; the agent never
 * sees the value either way.
 */
export function SecretApprovalCard({
  blockId,
  approval,
  embedded,
}: {
  blockId: string;
  approval: SecretApproval;
  embedded?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pad = embedded ? "" : "px-4";

  const command = isCommandApproval(approval);
  const program = isProgramApproval(approval);

  if (approval.state !== "pending") {
    if (program)
      return (
        <div className={`${pad} py-2`}>
          <div className="flex items-start gap-2 text-xs text-content/55">
            <Lock className="mt-px size-3.5 shrink-0" strokeWidth={1.75} />
            <span className="min-w-0 break-words">
              {approval.label} → <code>{approval.program}</code> {ANSWERED[approval.state]}
            </span>
          </div>
        </div>
      );
    if (command)
      return (
        <div className={`${pad} py-2`}>
          <div className="flex items-start gap-2 text-xs text-content/55">
            <Lock className="mt-px size-3.5 shrink-0" strokeWidth={1.75} />
            <span className="min-w-0 break-words">
              <code>{approval.target}</code>{" "}
              {approval.state === "deny"
                ? "not allowed"
                : approval.state === "chat"
                  ? `allowed (every ${approval.name} change in this chat)`
                  : "allowed once"}
            </span>
          </div>
        </div>
      );
    return (
      <div className={`${pad} py-2`}>
        <div className="flex items-center gap-2 text-xs text-content/55">
          <Lock className="size-3.5 shrink-0" strokeWidth={1.75} />
          <span>
            {approval.label} {ANSWERED[approval.state]}
            {approval.target ? ` · ${approval.target}` : ""}
          </span>
        </div>
      </div>
    );
  }

  const answer = async (state: SecretApprovalAnswerState) => {
    setBusy(true);
    setError(null);
    try {
      await settleSecretApproval(blockId, approval, state);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  };

  const chip =
    "rounded-md px-2.5 py-0.5 text-[11px] disabled:opacity-50";
  if (program)
    return (
      <div className={`${pad} py-2`} data-program-approval={approval.program}>
        <div className="rounded-lg border border-content/12 bg-content/[0.03] p-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <Lock className="size-4 shrink-0 text-content/60" strokeWidth={1.75} />
            <span className="font-medium">
              Give {approval.label} to <code>{approval.program}</code>?
            </span>
            <code className="rounded bg-content/8 px-1.5 py-px text-[11px] text-content/60">
              {approval.name}
            </code>
          </div>
          <pre className="mt-2 whitespace-pre-wrap break-all rounded bg-content/8 px-2 py-1.5 font-mono text-[11px] text-content/80">
            {approval.target}
          </pre>
          <p className="mt-1.5 text-xs text-content/60">
            {approval.program} is not yet allowed for this{" "}
            {SECRET_KIND_LABEL[approval.kind].toLowerCase()}. It runs on this Mac; Irgatos fills
            the value in and the agent never sees it.
            {approval.interpreter
              ? ` ${approval.program} runs whatever script it is given, so check the command above. It can be allowed for this chat at most.`
              : ""}
          </p>
          <ScopeNotes approval={approval} />
          {error && <p className="mt-1.5 text-[11px] text-red-500">{error}</p>}
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy}
              className={`${chip} bg-content text-background-base hover:bg-content/80`}
              onClick={() => void answer("once")}
            >
              Allow once
            </button>
            <button
              type="button"
              disabled={busy}
              className={`${chip} bg-content/10 text-content/80 hover:bg-content/20`}
              onClick={() => void answer("chat")}
            >
              Allow in this chat
            </button>
            {!approval.interpreter && (
              <button
                type="button"
                disabled={busy}
                className={`${chip} bg-content/10 text-content/80 hover:bg-content/20`}
                onClick={() => void answer("always")}
              >
                Always allow {approval.program}
              </button>
            )}
            <span className="flex-1" />
            <button
              type="button"
              disabled={busy}
              className={`${chip} bg-content/10 text-content/70 hover:bg-content/20`}
              onClick={() => void answer("deny")}
            >
              Deny
            </button>
          </div>
        </div>
      </div>
    );
  if (command)
    return (
      <div className={`${pad} py-2`} data-command-approval={approval.name}>
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/[0.05] p-3 text-sm">
          <div className="flex items-center gap-2">
            <Lock className="size-4 shrink-0 text-content/60" strokeWidth={1.75} />
            <span className="font-medium">Run this {approval.label} change?</span>
          </div>
          <pre className="mt-2 whitespace-pre-wrap break-all rounded bg-content/8 px-2 py-1.5 font-mono text-[11px] text-content/80">
            {approval.target}
          </pre>
          <p className="mt-1.5 text-xs text-content/60">
            It runs on this Mac with your own {approval.name} sign-in and can change your Cloudflare
            account.
            {approval.method === "+stdin" ? " The agent also gives it a value on stdin (not shown)." : ""}
          </p>
          {error && <p className="mt-1.5 text-[11px] text-red-500">{error}</p>}
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy}
              className={`${chip} bg-content text-background-base hover:bg-content/80`}
              onClick={() => void answer("once")}
            >
              Allow once
            </button>
            <button
              type="button"
              disabled={busy}
              className={`${chip} bg-content/10 text-content/80 hover:bg-content/20`}
              onClick={() => void answer("chat")}
            >
              Allow {approval.name} changes in this chat
            </button>
            <span className="flex-1" />
            <button
              type="button"
              disabled={busy}
              className={`${chip} bg-content/10 text-content/70 hover:bg-content/20`}
              onClick={() => void answer("deny")}
            >
              Deny
            </button>
          </div>
        </div>
      </div>
    );
  return (
    <div className={`${pad} py-2`} data-secret-approval={approval.name}>
      <div className="rounded-lg border border-content/12 bg-content/[0.03] p-3 text-sm">
        <div className="flex items-center gap-2">
          <Lock className="size-4 shrink-0 text-content/60" strokeWidth={1.75} />
          <span className="font-medium">Use {approval.label}?</span>
          <code className="rounded bg-content/8 px-1.5 py-px text-[11px] text-content/60">
            {approval.name}
          </code>
        </div>
        <p className="mt-1 text-xs text-content/60">
          The agent wants this {SECRET_KIND_LABEL[approval.kind].toLowerCase()} for{" "}
          {[approval.method, approval.target].filter(Boolean).join(" ") || approval.action}. Irgatos
          fills it in; the agent never sees it.
        </p>
        <ScopeNotes approval={approval} />
        {error && <p className="mt-1.5 text-[11px] text-red-500">{error}</p>}
        <div className="mt-2 flex flex-wrap gap-2">
          <button
            type="button"
            disabled={busy}
            className={`${chip} bg-content text-background-base hover:bg-content/80`}
            onClick={() => void answer("once")}
          >
            Allow once
          </button>
          <button
            type="button"
            disabled={busy}
            className={`${chip} bg-content/10 text-content/80 hover:bg-content/20`}
            onClick={() => void answer("chat")}
          >
            Allow in this chat
          </button>
          <span className="flex-1" />
          <button
            type="button"
            disabled={busy}
            className={`${chip} bg-content/10 text-content/70 hover:bg-content/20`}
            onClick={() => void answer("deny")}
          >
            Deny
          </button>
        </div>
      </div>
    </div>
  );
}

/** What "in this chat" covers, and a warning when the value travels unencrypted. */
function ScopeNotes({ approval }: { approval: SecretApproval }) {
  const plain = approval.target.startsWith("http://");
  if (!approval.chatScope && !plain) return null;
  return (
    <>
      {plain ? (
        <p className="mt-1.5 text-xs text-amber-500">
          Plain http: the value crosses your network unencrypted, and any program listening at that
          address receives it.
        </p>
      ) : null}
      {approval.chatScope ? (
        <p className="mt-1.5 text-[11px] text-content/50">
          “In this chat” covers {approval.chatScope}, for the next 24 hours.
        </p>
      ) : null}
    </>
  );
}
