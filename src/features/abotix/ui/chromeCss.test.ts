import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync("src/styles/abotix/chrome.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** Every selector of the file's flat rules, split on top-level commas. */
function selectors(): string[] {
  const out: string[] = [];
  for (const [, list] of css.matchAll(/([^{}]+)\{/g)) {
    let depth = 0;
    let start = 0;
    for (let at = 0; at <= list.length; at++) {
      const ch = list[at];
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      else if ((ch === "," && depth === 0) || at === list.length) {
        out.push(list.slice(start, at).replace(/\s+/g, " ").trim());
        start = at + 1;
      }
    }
  }
  return out;
}

describe("abotix/chrome.css", () => {
  it("keeps every rule behind html.ui-abotix", () => {
    const all = selectors();
    // shortcut: flat rules only; an @media block would need the full parser in appearance.test.ts.
    expect(all.filter((s) => s.startsWith("@"))).toEqual([]);
    expect(all.length).toBeGreaterThan(30);
    for (const selector of all) expect(selector, selector).toMatch(/^html\.ui-abotix(?![\w-])/);
  });

  it("is imported by abotix.css", () => {
    expect(readFileSync("src/styles/abotix.css", "utf8")).toMatch(/@import "\.\/abotix\/chrome\.css";/);
  });

  it("styles both the light and the dark scheme", () => {
    const all = selectors();
    expect(all.some((s) => s.startsWith("html.ui-abotix.theme-light"))).toBe(true);
    expect(all.some((s) => s.startsWith("html.ui-abotix:not(.theme-light)"))).toBe(true);
  });

  it("covers Settings, Search, Artifacts, the Irgat profile, modals, popovers and toasts", () => {
    for (const hook of [
      "[data-app-settings]",
      "[data-app-search]",
      "[data-artifact-card]",
      '[aria-label="Overview"]',
      '[role="dialog"]',
      "[data-popover-side]",
      "[data-decision]",
      "[data-ponytail-mode]",
    ]) {
      expect(css, hook).toContain(hook);
    }
  });
});
