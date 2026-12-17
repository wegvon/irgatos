import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync("src/styles/abotix/comms.css", "utf8");

/** Every selector in the sheet, comments and at-rule preludes left out. */
function selectorsOf(source: string): string[] {
  const selectors: string[] = [];
  const clean = source.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const match of clean.matchAll(/([^{};]+)\{/g)) {
    const prelude = match[1].trim();
    if (prelude.startsWith("@")) continue;
    // Split on top-level commas only: `:is(a, b)` stays one selector.
    let depth = 0;
    let start = 0;
    for (let at = 0; at < prelude.length; at++) {
      const char = prelude[at];
      if (char === "(") depth++;
      else if (char === ")") depth--;
      else if (char === "," && depth === 0) {
        selectors.push(prelude.slice(start, at).trim());
        start = at + 1;
      }
    }
    selectors.push(prelude.slice(start).trim());
  }
  return selectors;
}

describe("abotix/comms.css", () => {
  const selectors = selectorsOf(css);

  it("keeps every rule behind html.ui-abotix", () => {
    expect(selectors.length).toBeGreaterThan(20);
    for (const selector of selectors) {
      expect(selector, selector).toMatch(/^html\.ui-abotix(?![\w-])/);
    }
  });

  it("covers Mail, Inbox, Reminders and Feed", () => {
    for (const hook of ["[data-abx-thread]", "[data-abx-item]", "[data-reminder-row]", "[data-abx-post]"]) {
      expect(selectors.some((s) => s.includes(hook)), hook).toBe(true);
    }
  });
});
