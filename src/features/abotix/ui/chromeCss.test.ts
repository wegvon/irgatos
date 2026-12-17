import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync("src/styles/abotix/chrome.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/**
 * Every innermost rule as [selector, declarations], lists split on top-level
 * commas. A grouping prelude (@media, @supports) wraps braces, so it never
 * matches and its inner rules are checked; @font-face would match and fail.
 */
function rules(): [string, string][] {
  const out: [string, string][] = [];
  for (const [, list, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    let depth = 0;
    let start = 0;
    for (let at = 0; at <= list.length; at++) {
      const ch = list[at];
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      else if ((ch === "," && depth === 0) || at === list.length) {
        out.push([list.slice(start, at).replace(/\s+/g, " ").trim(), body]);
        start = at + 1;
      }
    }
  }
  return out;
}

const selectors = () => rules().map(([selector]) => selector);

/** All .tsx sources under src/, joined. */
function tsxSources(dir = "src"): string {
  return readdirSync(dir, { withFileTypes: true })
    .map((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return tsxSources(path);
      return entry.name.endsWith(".tsx") && !entry.name.includes(".test.") ? readFileSync(path, "utf8") : "";
    })
    .join("\n");
}

describe("abotix/chrome.css", () => {
  it("keeps every rule behind html.ui-abotix", () => {
    const all = selectors();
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

  it("targets only data-* hooks the app renders", () => {
    const source = tsxSources();
    const hooks = new Set([...css.matchAll(/\[(data-[a-z-]+)/g)].map(([, hook]) => hook));
    expect(hooks.size).toBeGreaterThan(10);
    for (const hook of hooks) expect(source.includes(hook), hook).toBe(true);
  });

  it("leaves the setting group's border colour to the search-reveal flash", () => {
    for (const [selector, body] of rules()) {
      if (selector.includes("[data-setting-group]") && !selector.includes(".settings-row")) {
        expect(body, selector).not.toMatch(/border(-color)?\s*:/);
      }
    }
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
