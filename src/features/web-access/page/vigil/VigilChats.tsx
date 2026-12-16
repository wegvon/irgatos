import { useMemo, useState } from "react";
import {
  FLEET_BUCKET_LABEL,
  FLEET_BUCKETS,
  type FleetBucket,
  type FleetEntry,
} from "../../../fleet/model/fleet";
import type { WebOverview } from "../../model/protocol";
import { ago } from "../format";
import { navigate } from "../route";
import { allEntries, matches } from "../ui/Chats";
import { place, subtitle } from "../ui/ChatRow";
import { Harness, Spinner } from "../ui/parts";
import { Search } from "../../../../shared/ui/icons";
import { Card, PageHeader, Pill, Tabs, type Tone } from "./kit";

export const BUCKET_TONE: Record<FleetBucket, Tone> = {
  needsYou: "warn",
  running: "info",
  review: "pos",
  interrupted: "neg",
  idle: "neutral",
};

/** One chat as a Vigil list row: agent, title, where and what, status. */
export function VigilChatRow({ entry, now }: { entry: FleetEntry; now: number }) {
  return (
    <button
      className="ig-list-row web-press"
      onClick={() => navigate({ name: "chat", id: entry.sessionId })}
    >
      <span className="ig-ico">
        <Harness harness={entry.harness} className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="ig-strong block truncate">{entry.title}</span>
        <span className="ig-meta block truncate">
          {place(entry)} · {subtitle(entry)}
        </span>
      </span>
      <span className="flex shrink-0 flex-col items-end gap-1">
        <Pill tone={BUCKET_TONE[entry.bucket]}>
          {FLEET_BUCKET_LABEL[entry.bucket]}
        </Pill>
        <span className="ig-meta tabular-nums">{ago(entry.at, now) || "now"}</span>
      </span>
    </button>
  );
}

type Filter = FleetBucket | "all";

/** Every open chat in one card: status tabs with counts, and a search. */
export function VigilChats({
  overview,
  filter,
  now,
}: {
  overview: WebOverview | null;
  filter?: FleetBucket;
  now: number;
}) {
  const [query, setQuery] = useState("");
  const entries = useMemo(() => {
    if (!overview) return [];
    const words = query.trim();
    return (filter ? overview[filter] : allEntries(overview)).filter(
      (entry) => !words || matches(entry, words),
    );
  }, [overview, filter, query]);
  const setFilter = (next: Filter) =>
    navigate({ name: "chats", ...(next !== "all" ? { filter: next } : {}) }, true);
  const total = overview ? allEntries(overview).length : 0;

  return (
    <div className="vg-page">
      <div className="vg-stack">
        <PageHeader
          title="Chats"
          sub={overview ? `${total} open on your Mac` : "Loading…"}
        />
        <Tabs<Filter>
          label="Status"
          value={filter ?? "all"}
          onChange={setFilter}
          items={[
            { id: "all", label: "All", count: total },
            ...FLEET_BUCKETS.map((bucket) => ({
              id: bucket,
              label: FLEET_BUCKET_LABEL[bucket],
              count: overview?.[bucket].length ?? 0,
            })),
          ]}
        />
        <label className="ig-search">
          <Search className="size-4 shrink-0" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Filter by title, project or branch"
            aria-label="Filter chats"
            autoCapitalize="off"
            autoCorrect="off"
          />
        </label>
        <Card>
          {!overview ? (
            <div className="ig-empty">
              <Spinner />
            </div>
          ) : entries.length ? (
            entries.map((entry) => (
              <VigilChatRow key={entry.sessionId} entry={entry} now={now} />
            ))
          ) : (
            <p className="ig-empty">
              {query ? "No chat matches." : "No chats here right now."}
            </p>
          )}
        </Card>
      </div>
    </div>
  );
}
