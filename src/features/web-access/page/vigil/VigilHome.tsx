import type { WebOverview, WebUsage } from "../../model/protocol";
import { read, usePoll } from "../client";
import { greeting, plural } from "../format";
import { navigate } from "../route";
import { DeployWaiting, Waiting, WaitingTask } from "../ui/Home";
import { Harness, Spinner } from "../ui/parts";
import { resetIn } from "../ui/Usage";
import {
  Activity,
  Bell,
  CheckCircle,
  ChevronRight,
  Eye,
  Gauge,
  Pause,
} from "../../../../shared/ui/icons";
import { Card, Kpi, PageHeader, PillMeter } from "./kit";
import { VigilChatRow } from "./VigilChats";

/** Same bands as the Mac's meters: amber from 80%, red from 90%. */
const meterColor = (used: number) =>
  used >= 90 ? "var(--ig-neg)" : used >= 80 ? "var(--ig-warn)" : "var(--ig-accent)";

/**
 * Vigil's overview: four numbers that open their list, what waits on you
 * (answered in place), what is moving, and the providers' usage limits.
 */
export function VigilHome({
  overview,
  now,
  onReload,
}: {
  overview: WebOverview | null;
  now: number;
  onReload: () => void;
}) {
  const needsYou = overview?.needsYou ?? [];
  const tasks = overview?.waitingTasks ?? [];
  const waiting = needsYou.length + tasks.length;
  const moving = overview
    ? [...overview.interrupted, ...overview.review, ...overview.running]
    : [];
  const owner = overview?.owner;

  return (
    <div className="vg-page">
      <div className="vg-stack">
        <PageHeader
          title={`${greeting(now)}${owner ? `, ${owner}` : ""}`}
          sub={
            overview
              ? waiting
                ? `${plural(waiting, "thing")} waiting on you · ${overview.running.length} running`
                : `Nothing waits on you · ${overview.running.length} running`
              : "Connecting to your Mac…"
          }
        />
        <div className="ig-kpis">
          <Kpi
            icon={<Bell className="size-4" />}
            label="Needs you"
            value={waiting}
            tone="warn"
            note={waiting ? "Approvals and questions" : "All clear"}
            onClick={() =>
              document
                .getElementById("needs-you")
                ?.scrollIntoView({ behavior: "smooth", block: "start" })
            }
          />
          <Kpi
            icon={<Activity className="size-4" />}
            label="Running"
            value={overview?.running.length ?? 0}
            tone="info"
            note="Agents at work"
            onClick={() => navigate({ name: "chats", filter: "running" })}
          />
          <Kpi
            icon={<Eye className="size-4" />}
            label="Ready to review"
            value={overview?.review.length ?? 0}
            tone="pos"
            note="Finished turns"
            onClick={() => navigate({ name: "chats", filter: "review" })}
          />
          <Kpi
            icon={<Pause className="size-4" />}
            label="Stopped"
            value={overview?.interrupted.length ?? 0}
            tone="neg"
            note="Ended before finishing"
            onClick={() => navigate({ name: "chats", filter: "interrupted" })}
          />
        </div>
        <div className="ig-grid-2">
          <div className="flex min-w-0 flex-col gap-3">
            <Card
              id="needs-you"
              title="Needs you"
              sub={waiting ? "Answer here, or open the chat" : undefined}
            >
              {!overview ? (
                <div className="ig-empty">
                  <Spinner />
                </div>
              ) : waiting ? (
                <div className="flex flex-col gap-2.5">
                  {tasks.map((entry) => (
                    <WaitingTask
                      key={`task:${entry.irgatId}:${entry.task.id}`}
                      entry={entry}
                      now={now}
                      onReload={onReload}
                    />
                  ))}
                  {needsYou.flatMap((entry) => [
                    ...entry.requests.map((request) => (
                      <Waiting
                        key={`${entry.sessionId}:${request.requestId}`}
                        entry={entry}
                        request={request}
                        now={now}
                      />
                    )),
                    ...(entry.deploys ?? []).map((request) => (
                      <DeployWaiting
                        key={`${entry.sessionId}:deploy:${request.id}`}
                        entry={entry}
                        request={request}
                      />
                    )),
                  ])}
                </div>
              ) : (
                <p className="ig-empty flex items-center justify-center gap-2">
                  <CheckCircle className="size-4 text-(--ig-pos)" />
                  Nothing waits on you.
                </p>
              )}
            </Card>
            <Card
              title="Active chats"
              action={
                <button
                  className="ig-btn web-press h-8 px-2.5 text-[13px]"
                  onClick={() => navigate({ name: "chats" })}
                >
                  All chats
                  <ChevronRight className="size-3.5" />
                </button>
              }
            >
              {moving.length ? (
                moving
                  .slice(0, 8)
                  .map((entry) => (
                    <VigilChatRow key={entry.sessionId} entry={entry} now={now} />
                  ))
              ) : (
                <p className="ig-empty">
                  {overview ? "No chat is running or waiting for review." : "…"}
                </p>
              )}
            </Card>
          </div>
          <UsageCard />
        </div>
      </div>
    </div>
  );
}

/** Each provider account's limits as Ingot pill meters. */
function UsageCard() {
  const usage = usePoll<WebUsage>(
    "usage",
    () => read<WebUsage>("usage"),
    (data) =>
      data?.accounts.some((account) => account.tone === "checking")
        ? 4_000
        : 60_000,
  );
  const data = usage.data;
  const now = data?.at ?? Date.now();
  return (
    <Card
      title={
        <>
          <Gauge className="size-4 text-(--ig-muted)" />
          Usage limits
        </>
      }
      sub="Share of each window already used"
    >
      {data?.accounts.length ? (
        <div className="flex flex-col gap-5">
          {data.accounts.map((account) => (
            <div
              key={`${account.provider}:${account.account ?? ""}`}
              className="flex flex-col gap-3"
            >
              <div className="flex min-w-0 items-center gap-2">
                <Harness harness={account.provider} className="size-4" />
                <span className="ig-strong truncate">
                  {account.title}
                  {account.account ? (
                    <span className="font-normal text-(--ig-muted)"> · {account.account}</span>
                  ) : null}
                </span>
                <span className="ig-meta ml-auto shrink-0">{account.status}</span>
              </div>
              {account.windows.map((window) => (
                <PillMeter
                  key={window.title}
                  value={window.usedPercent}
                  color={meterColor(window.usedPercent)}
                  label={window.title}
                  detail={
                    window.resetsAt == null
                      ? undefined
                      : window.resetsAt <= now
                        ? "reset due"
                        : `resets in ${resetIn(window.resetsAt - now)}`
                  }
                />
              ))}
            </div>
          ))}
        </div>
      ) : (
        <p className="ig-empty">
          {data
            ? "No provider reports usage limits."
            : usage.error
              ? usage.error.message
              : "Checking…"}
        </p>
      )}
    </Card>
  );
}
