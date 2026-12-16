import type { ReactNode } from "react";
import {
  parseCriteria,
  parseCriteriaCheck,
  parseLimitations,
  type CriterionCheck,
  type CriterionVerdict,
} from "../../../goals/model/criteria";
import { Markdown } from "./Markdown";
import {
  CheckCircle,
  CheckList,
  CircleAlert,
  CircleHelp,
  CircleX,
} from "../../../../shared/ui/icons";

/**
 * A goal's tagged lists in an agent reply (`<completion_criteria>`,
 * `<criteria_check>`, `<known_limitations>`) as cards that stand out from
 * the prose: what "done" means, how each point came out, what is left.
 */

const TAGS = {
  completion_criteria: "criteria",
  criteria_check: "check",
  known_limitations: "limits",
} as const;

type Kind = (typeof TAGS)[keyof typeof TAGS];

export type GoalSection =
  | { kind: "text"; text: string }
  | { kind: "criteria"; items: string[] }
  | { kind: "check"; items: CriterionCheck[] }
  | { kind: "limits"; items: string[] };

const OPEN = /<(completion_criteria|criteria_check|known_limitations)>/;

function section(kind: Kind, body: string): GoalSection | null {
  if (kind === "check") {
    const items = parseCriteriaCheck(`<criteria_check>${body}</criteria_check>`);
    return items ? { kind, items } : null;
  }
  const items =
    kind === "criteria"
      ? parseCriteria(`<completion_criteria>${body}</completion_criteria>`)
      : parseLimitations(`<known_limitations>${body}</known_limitations>`);
  return items ? { kind, items } : null;
}

/**
 * The reply cut into prose and tagged lists, in order. A list still being
 * written shows what has arrived; a tag cut off mid-word is held back.
 */
export function goalSections(text: string): GoalSection[] {
  if (!text.includes("<")) return [{ kind: "text", text }];
  const out: GoalSection[] = [];
  let rest = text;
  for (;;) {
    const match = OPEN.exec(rest);
    if (!match) break;
    const tag = match[1] as keyof typeof TAGS;
    const before = rest.slice(0, match.index);
    if (before.trim()) out.push({ kind: "text", text: before });
    const bodyStart = match.index + match[0].length;
    const close = rest.indexOf(`</${tag}>`, bodyStart);
    const body = rest.slice(bodyStart, close < 0 ? undefined : close);
    const found = section(TAGS[tag], close < 0 ? body.replace(/<\/?[a-z_]*$/, "") : body);
    if (found) out.push(found);
    if (close < 0) return out;
    rest = rest.slice(close + tag.length + 3);
  }
  // A tag still arriving: "<known_lim" should not flash on screen.
  const partial = /<\/?([a-z_]*)$/.exec(rest);
  if (partial && Object.keys(TAGS).some((name) => name.startsWith(partial[1])))
    rest = rest.slice(0, partial.index);
  if (rest.trim()) out.push({ kind: "text", text: rest });
  return out;
}

const VERDICT: Record<
  CriterionVerdict,
  { label: string; tone: string; icon: ReactNode }
> = {
  met: {
    label: "Met",
    tone: "var(--ok)",
    icon: <CheckCircle className="size-[18px]" />,
  },
  unmet: {
    label: "Not met",
    tone: "var(--bad)",
    icon: <CircleX className="size-[18px]" />,
  },
  unverified: {
    label: "Not checked",
    tone: "var(--warn)",
    icon: <CircleHelp className="size-[18px]" />,
  },
};

function Callout({
  tone,
  icon,
  title,
  badge,
  children,
}: {
  tone: string;
  icon: ReactNode;
  title: string;
  badge?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      className="goal-note my-1 overflow-hidden rounded-[18px] border-l-[3px] px-4 py-3"
      style={{
        borderColor: tone,
        background: `color-mix(in srgb, ${tone} 9%, transparent)`,
        boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${tone} 22%, transparent)`,
      }}
    >
      <header className="mb-2 flex items-center gap-2">
        <span style={{ color: tone }} className="flex shrink-0">
          {icon}
        </span>
        <h4 className="min-w-0 flex-1 text-[14px] font-semibold tracking-[-0.01em] text-(--ink)">
          {title}
        </h4>
        {badge}
      </header>
      {children}
    </section>
  );
}

function Item({ children }: { children: string }) {
  return (
    <div className="goal-note-item min-w-0 text-[15px] leading-snug text-(--ink)">
      <Markdown text={children} />
    </div>
  );
}

function CheckCard({ items }: { items: CriterionCheck[] }) {
  const met = items.filter((item) => item.verdict === "met").length;
  const tone = items.some((item) => item.verdict === "unmet")
    ? "var(--bad)"
    : met === items.length
      ? "var(--ok)"
      : "var(--warn)";
  return (
    <Callout
      tone={tone}
      icon={<CheckList className="size-[18px]" />}
      title="Checked against the goal"
      badge={
        <span
          className="shrink-0 rounded-full px-2 py-0.5 text-[12px] font-semibold tabular-nums"
          style={{
            color: tone,
            background: `color-mix(in srgb, ${tone} 16%, transparent)`,
          }}
        >
          {met}/{items.length} met
        </span>
      }
    >
      <ul className="flex flex-col gap-2.5">
        {items.map((item, index) => {
          const verdict = VERDICT[item.verdict];
          return (
            <li key={index} className="flex items-start gap-2.5">
              <span
                className="mt-[1px] flex shrink-0"
                style={{ color: verdict.tone }}
                aria-label={verdict.label}
                role="img"
              >
                {verdict.icon}
              </span>
              <div className="min-w-0 flex-1">
                <Item>{item.text}</Item>
                {item.evidence ? (
                  <div className="mt-0.5 text-[13px] leading-snug text-(--ink-2)">
                    <Markdown text={item.evidence} />
                  </div>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </Callout>
  );
}

function ListCard({
  kind,
  items,
}: {
  kind: "criteria" | "limits";
  items: string[];
}) {
  const limits = kind === "limits";
  const tone = limits ? "var(--warn)" : "var(--accent)";
  return (
    <Callout
      tone={tone}
      icon={
        limits ? (
          <CircleAlert className="size-[18px]" />
        ) : (
          <CheckList className="size-[18px]" />
        )
      }
      title={limits ? "Known limitations" : "Done when"}
      badge={
        limits ? (
          <span
            className="shrink-0 rounded-full px-2 py-0.5 text-[12px] font-semibold tabular-nums"
            style={{
              color: tone,
              background: `color-mix(in srgb, ${tone} 16%, transparent)`,
            }}
          >
            {items.length}
          </span>
        ) : null
      }
    >
      <ul className="flex flex-col gap-2">
        {items.map((item, index) => (
          <li key={index} className="flex items-start gap-2.5">
            <span
              className="mt-[7px] size-1.5 shrink-0 rounded-full"
              style={{ background: tone }}
              aria-hidden
            />
            <Item>{item}</Item>
          </li>
        ))}
      </ul>
    </Callout>
  );
}

/** An agent reply with its goal lists drawn as cards. */
export function GoalReply({
  text,
  streaming,
}: {
  text: string;
  streaming?: boolean;
}) {
  const sections = goalSections(text);
  const only = sections[0];
  if (sections.length === 1 && only?.kind === "text")
    return <Markdown text={only.text} streaming={streaming} />;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {sections.map((entry, index) =>
        entry.kind === "text" ? (
          <Markdown
            key={index}
            text={entry.text}
            streaming={streaming && index === sections.length - 1}
          />
        ) : entry.kind === "check" ? (
          <CheckCard key={index} items={entry.items} />
        ) : (
          <ListCard key={index} kind={entry.kind} items={entry.items} />
        ),
      )}
    </div>
  );
}
