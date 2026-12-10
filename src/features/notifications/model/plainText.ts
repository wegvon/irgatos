/**
 * Turns an agent's Markdown reply into one calm line for a banner: no fences,
 * no agent XML blocks, no Markdown marks. Returns "" when nothing readable is
 * left (a reply that is all code), so callers can pick their own fallback.
 */
export function plainParagraph(text: string): string {
  const prose = text
    // Agent blocks such as <criteria_check>…</criteria_check>.
    .replace(/<([a-z]+[_-][\w-]*)(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>/gi, "\n\n")
    // Stray agent-style tags; HTML-ish text like `<file>` is left alone.
    .replace(/<\/?[a-z]+[_-][\w-]*(?:\s[^>]*)?\/?>/gi, "")
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, "\n\n");
  let heading = "";
  for (const paragraph of prose.split(/\n\s*\n/)) {
    const line = paragraph
      .split("\n")
      .filter((row) => !/^\s*\|?[\s:|-]*-{3,}[\s:|-]*\|?\s*$/.test(row))
      .filter((row) => !/^\s*([-*_])(\s*\1){2,}\s*$/.test(row))
      .map((row) =>
        row
          .replace(/^\s*(?:>\s?)+/, "")
          .replace(/^\s*#{1,6}\s+/, "")
          .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
          .replace(/^\s*\|(.*?)\|?\s*$/, (_, cells: string) =>
            cells.split("|").map((cell) => cell.trim()).filter(Boolean).join(" · "),
          ),
      )
      .join(" ");
    const plain = inlinePlain(line).replace(/\s+/g, " ").trim();
    if (!/[\p{L}\p{N}]/u.test(plain)) continue;
    // A bare "## Summary" says little; prefer the prose under it.
    if (/^\s*#{1,6}\s/.test(paragraph) && !paragraph.trim().includes("\n")) {
      heading ||= plain;
      continue;
    }
    return plain;
  }
  return heading;
}

function inlinePlain(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(`+)([^`]+?)\1/g, "$2")
    .replace(/(\*\*|__|~~)(?=\S)([\s\S]*?\S)\1/g, "$2")
    .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?!\w)/g, "$1$2")
    .replace(/(^|[^\w])_(?=\S)([^_\n]*?\S)_(?!\w)/g, "$1$2");
}

/** Cuts at the last whole word that fits and adds "…". */
export function clipWords(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  const kept = space > max * 0.6 ? cut.slice(0, space) : cut;
  return `${kept.replace(/[\s,;:.\-–—]+$/, "")}…`;
}

/** "irgat/irgat-isolation-scope-faz2" → "isolation-scope-faz2", kept short. */
export function shortBranch(branch: string, max = 28): string {
  const name = branch.replace(
    /^(?:irgat\/(?:irgat-)?|(?:feat|feature|fix|chore|bugfix|hotfix)\/)/i,
    "",
  );
  if (name.length <= max) return name;
  const cut = name.slice(0, max - 1);
  const dash = cut.lastIndexOf("-");
  return `${dash > max * 0.5 ? cut.slice(0, dash) : cut}…`;
}
