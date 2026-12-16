import type { ReactNode } from "react";

/**
 * Vigil's page primitives, from the Ingot UI shell kit: page header, card,
 * KPI card, status pill, segmented tabs, switch and the pill meter chart.
 * Colours come from vigil.css (--ig-*), never from the components.
 */

export type Tone = "pos" | "neg" | "warn" | "info" | "neutral";

const TONE_INK: Record<Tone, string> = {
  pos: "var(--ig-pos-ink)",
  neg: "var(--ig-neg-ink)",
  warn: "var(--ig-warn-ink)",
  info: "var(--ig-accent)",
  neutral: "var(--ig-ink)",
};

export function PageHeader({
  title,
  sub,
  actions,
}: {
  title: string;
  sub?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="ig-head">
      <div className="min-w-0">
        <h1 className="ig-title">{title}</h1>
        {sub ? <p className="ig-sub">{sub}</p> : null}
      </div>
      {actions ? <div className="ig-actions">{actions}</div> : null}
    </div>
  );
}

export function Card({
  title,
  sub,
  action,
  id,
  children,
}: {
  title?: ReactNode;
  sub?: ReactNode;
  action?: ReactNode;
  id?: string;
  children: ReactNode;
}) {
  return (
    <section
      id={id}
      className="ig-card scroll-mt-4"
      aria-label={typeof title === "string" ? title : undefined}
    >
      {title || action ? (
        <div className="ig-card-head">
          <div className="min-w-0">
            {title ? <h2 className="ig-card-title">{title}</h2> : null}
            {sub ? <p className="ig-card-sub">{sub}</p> : null}
          </div>
          {action}
        </div>
      ) : null}
      {children}
    </section>
  );
}

/** A KPI tile: label with its icon, the value, a short note; tappable. */
export function Kpi({
  icon,
  label,
  value,
  note,
  tone,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  value: number | string;
  note?: string;
  tone?: Tone;
  onClick?: () => void;
}) {
  return (
    <button className="ig-card ig-kpi web-press" onClick={onClick}>
      <div className="ig-kpi-label">
        {icon}
        <span className="min-w-0 flex-1 truncate">{label}</span>
      </div>
      <div
        className="ig-kpi-value"
        // A tone only colours a count that is not zero: zero needs nothing.
        style={tone && value ? { color: TONE_INK[tone] } : undefined}
      >
        {value}
      </div>
      {note ? <div className="ig-kpi-note">{note}</div> : null}
    </button>
  );
}

export function Pill({
  tone = "neutral",
  children,
}: {
  tone?: Tone;
  children: ReactNode;
}) {
  return (
    <span className="ig-pill" data-tone={tone}>
      {children}
    </span>
  );
}

export function Tabs<T extends string>({
  value,
  onChange,
  items,
  label,
}: {
  value: T;
  onChange: (value: T) => void;
  items: { id: T; label: string; count?: number }[];
  label: string;
}) {
  return (
    <div className="ig-tabs" role="tablist" aria-label={label}>
      {items.map((item) => (
        <button
          key={item.id}
          role="tab"
          aria-selected={item.id === value}
          className="ig-tab"
          onClick={() => onChange(item.id)}
        >
          {item.label}
          {item.count !== undefined ? (
            <span className="ig-n">{item.count}</span>
          ) : null}
        </button>
      ))}
    </div>
  );
}

export function Switch({
  on,
  onChange,
  label,
}: {
  on: boolean;
  onChange: (on: boolean) => void;
  label: string;
}) {
  return (
    <button
      role="switch"
      aria-checked={on}
      aria-label={label}
      className="ig-switch"
      onClick={() => onChange(!on)}
    />
  );
}

/** Ingot's pill meter: a quota as a row of pills, the used ones in `color`. */
export function PillMeter({
  value,
  label,
  detail,
  color = "var(--ig-accent)",
  pills = 24,
}: {
  /** 0-100. */
  value: number;
  label: ReactNode;
  detail?: ReactNode;
  color?: string;
  pills?: number;
}) {
  const used = Math.max(0, Math.min(100, value));
  const on = Math.round((used / 100) * pills);
  return (
    <div className="w-full">
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <span className="min-w-0 truncate text-[13px] text-(--ig-muted)">
          {label}
        </span>
        <span className="shrink-0 text-[13.5px] font-medium tabular-nums text-(--ig-ink)">
          {Math.round(used)}%
          {detail ? (
            <span className="font-normal text-(--ig-faint)"> · {detail}</span>
          ) : null}
        </span>
      </div>
      <div
        className="flex h-6 gap-[3px]"
        role="meter"
        aria-valuenow={Math.round(used)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={typeof label === "string" ? label : undefined}
      >
        {Array.from({ length: pills }, (_, index) => (
          <span
            key={index}
            className="flex-1 rounded-full"
            style={
              index < on
                ? {
                    background: `linear-gradient(color-mix(in srgb, ${color}, var(--ig-surface) 13%), ${color})`,
                    boxShadow:
                      "inset 0 1px 0 color-mix(in srgb, var(--ig-surface) 30%, transparent)",
                  }
                : { background: `color-mix(in srgb, ${color}, var(--ig-surface) 84%)` }
            }
          />
        ))}
      </div>
    </div>
  );
}
