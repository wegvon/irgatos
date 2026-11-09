import type { ApprovalDecision } from "./types";

/** The options an ACP `session/request_permission` offers. */
export type AcpPermissionOptions = {
  ids: string[];
  /** Advertised semantic kind per id (`allow_once`, `reject_always`, …). */
  kinds: Record<string, string>;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Reads `options`, tolerating `optionId`, `option_id` or `id`. */
export function readPermissionOptions(raw: unknown): AcpPermissionOptions {
  const ids: string[] = [];
  const kinds: Record<string, string> = {};
  for (const item of Array.isArray(raw) ? raw : []) {
    const option = record(item);
    const id = option?.optionId ?? option?.option_id ?? option?.id;
    if (typeof id !== "string" || ids.includes(id)) continue;
    ids.push(id);
    if (typeof option?.kind === "string") kinds[id] = option.kind;
  }
  return { ids, kinds };
}

const YES = /allow|proceed|approve|accept|yes|confirm|continue/i;
const NO = /reject|deny|cancel|decline|abort|\bno\b/i;

/**
 * ACP option ids are opaque: prefer the advertised kind, then the ids agents
 * have used, then anything that reads as the decision.
 */
export function choosePermissionOption(
  decision: ApprovalDecision,
  options: AcpPermissionOptions,
  preferAlways = false,
): string | null {
  const { ids, kinds } = options;
  const allow = decision === "allow";
  const kindOrder = allow
    ? preferAlways ? ["allow_always", "allow_once"] : ["allow_once", "allow_always"]
    : ["reject_once", "reject_always"];
  for (const kind of kindOrder) {
    const id = ids.find((candidate) => kinds[candidate]?.toLowerCase() === kind);
    if (id) return id;
  }
  const named = allow
    ? preferAlways
      ? ["allow-always", "allow_always", "allow-once", "allow_once", "allow"]
      : ["allow-once", "allow_once", "allow-always", "allow_always", "allow"]
    : ["reject-once", "reject_once", "reject-always", "reject_always", "reject", "deny"];
  for (const id of named) if (ids.includes(id)) return id;
  const prefix = allow ? "allow" : "reject";
  const byKind = ids.find((id) => kinds[id]?.toLowerCase().startsWith(prefix));
  if (byKind) return byKind;
  return ids.find((id) => (allow ? YES.test(id) && !NO.test(id) : NO.test(id))) ?? null;
}

/** One line for the transcript when an access mode failed to auto-answer. */
export function permissionShapeNote(
  agent: string,
  kind: string | undefined,
  options: AcpPermissionOptions,
  /** Anything else worth seeing, e.g. the modes the agent advertised. */
  extra?: string,
): string {
  const shown = options.ids
    .map((id) => `${id}:${options.kinds[id] ?? "?"}`)
    .join(", ");
  return `${agent} asked despite Full access (kind ${kind ?? "?"}; options ${shown || "none"}${
    extra ? `; ${extra}` : ""
  }).`;
}
