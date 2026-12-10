import { useEffect, useState, type ReactNode } from "react";
import {
  loadTokenUsageSessions,
  TOKEN_USAGE_CHATS,
} from "../../quotas/data/tokenUsageSource";
import { formatTokens } from "../../sessions/model/contextUsage";
import {
  summarizeTokenUsage,
  type TokenUsageSummary,
} from "../../quotas/model/tokenUsageSummary";

const message = (caught: unknown) =>
  caught instanceof Error ? caught.message : String(caught);

function List({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="pt-3">
      <h3 className="pb-1.5 text-[12px] font-medium text-content/55">
        {title}
      </h3>
      <ul className="overflow-hidden rounded-xl border border-content/10 bg-content/3">
        {children}
      </ul>
    </div>
  );
}

function Row({
  label,
  detail,
  value,
}: {
  label: string;
  detail?: string;
  value: string;
}) {
  return (
    <li className="flex items-baseline gap-3 border-b border-content/5 px-4 py-2.5 text-[12.5px] last:border-b-0">
      <span className="min-w-0 flex-1 truncate text-content" title={label}>
        {label}
        {detail ? <span className="pl-2 text-content/45">{detail}</span> : null}
      </span>
      <span className="shrink-0 text-content tabular-nums">{value}</span>
    </li>
  );
}

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * Which chats and projects used the most tokens, from the newest chats'
 * provider-reported turns. Reads once `refreshKey` is set and again whenever
 * it changes; an undefined key (still loading) holds the last result.
 */
export function TokenUsageCard({ refreshKey }: { refreshKey: unknown }) {
  const [summary, setSummary] = useState<TokenUsageSummary | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (refreshKey === undefined) return;
    let live = true;
    void loadTokenUsageSessions().then(
      (sessions) => {
        if (!live) return;
        setSummary(summarizeTokenUsage(sessions));
        setError("");
      },
      (caught: unknown) => {
        if (live) setError(message(caught));
      },
    );
    return () => {
      live = false;
    };
  }, [refreshKey]);

  const totals = summary?.totals;
  return (
    <section aria-label="Token usage" className="pb-6">
      <div className="flex items-baseline gap-2 pb-2">
        <h2 className="text-[13px] font-semibold text-content">Token usage</h2>
        <span className="text-[12px] text-content/40">
          Your {TOKEN_USAGE_CHATS} newest chats
        </span>
      </div>
      {error ? (
        <p role="alert" className="text-[12px] text-red-400">
          Couldn't read token usage: {error}
        </p>
      ) : !summary ? (
        <p className="text-[12px] text-content/55">Reading chats…</p>
      ) : !totals ? (
        <p className="rounded-xl border border-content/10 bg-content/3 px-4 py-3 text-[12.5px] text-content/55">
          No token data yet
          {summary.unreadable > 0
            ? ` · ${plural(summary.unreadable, "chat")} could not be read`
            : ""}
        </p>
      ) : (
        <>
          <div className="rounded-xl border border-content/10 bg-content/3 px-4 py-3">
            <div className="flex items-baseline gap-2">
              <span
                data-testid="token-total"
                className="text-[20px] font-semibold text-content tabular-nums"
              >
                {formatTokens(totals.total)}
              </span>
              <span className="text-[12px] text-content/55">
                tokens across {plural(summary.tracked, "chat")}
              </span>
            </div>
            <p
              data-testid="token-split"
              className="pt-1 text-[12px] text-content/55 tabular-nums"
            >
              Sent {formatTokens(totals.input)} · Reused from memory{" "}
              {formatTokens(totals.cacheRead)} · Saved to memory{" "}
              {formatTokens(totals.cacheWrite)} · Written{" "}
              {formatTokens(totals.output)}
            </p>
            {summary.untracked > 0 ? (
              <p className="pt-1 text-[12px] text-content/40">
                {plural(summary.untracked, "chat")}: no token data yet
              </p>
            ) : null}
            {summary.unreadable > 0 ? (
              <p className="pt-1 text-[12px] text-amber-400">
                {plural(summary.unreadable, "chat")} could not be read
              </p>
            ) : null}
          </div>
          <List title="Biggest chats">
            {summary.topSessions.map((session) => (
              <Row
                key={session.id}
                label={session.title}
                detail={[session.project, session.model]
                  .filter(Boolean)
                  .join(" · ")}
                value={formatTokens(session.tokens.total)}
              />
            ))}
          </List>
          <List title="By project">
            {summary.projects.map((project) => (
              <Row
                key={project.project}
                label={project.project}
                detail={plural(project.sessions, "chat")}
                value={formatTokens(project.total)}
              />
            ))}
          </List>
        </>
      )}
    </section>
  );
}
