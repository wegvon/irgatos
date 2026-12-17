import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** Every selector in a flat stylesheet (no at-rules), split on top-level commas. */
function selectorsOf(source: string): string[] {
  const css = source.replace(/\/\*[\s\S]*?\*\//g, "");
  const preludes = [...css.matchAll(/([^{}]+)\{/g)].map((match) => match[1]);
  return preludes.flatMap((prelude) => {
    const parts: string[] = [];
    let depth = 0;
    let start = 0;
    for (let at = 0; at < prelude.length; at++) {
      if (prelude[at] === "(") depth++;
      else if (prelude[at] === ")") depth--;
      else if (prelude[at] === "," && depth === 0) {
        parts.push(prelude.slice(start, at));
        start = at + 1;
      }
    }
    parts.push(prelude.slice(start));
    return parts.map((part) => part.replace(/\s+/g, " ").trim());
  });
}

describe("abotix/work.css", () => {
  const css = readFileSync("src/styles/abotix/work.css", "utf8");
  const selectors = selectorsOf(css);

  it("keeps every rule behind html.ui-abotix", () => {
    expect(selectors.length).toBeGreaterThan(40);
    for (const selector of selectors) {
      expect(selector, selector).toMatch(/^html\.ui-abotix(?![\w-])/);
    }
  });

  it("has no at-rules, so no selector escapes the scope check", () => {
    expect(css.replace(/\/\*[\s\S]*?\*\//g, "")).not.toContain("@");
  });

  it("is loaded by abotix.css, which index.css imports", () => {
    expect(readFileSync("src/styles/abotix.css", "utf8")).toMatch(
      /^(?:@import "[^"]+";\n)*@import "\.\/abotix\/work\.css";/,
    );
    expect(readFileSync("src/styles/index.css", "utf8")).toContain('@import "./abotix.css";');
  });

  it("tunes both the light and the dark theme", () => {
    expect(selectors.some((s) => s.startsWith("html.ui-abotix.theme-light "))).toBe(true);
    expect(selectors.some((s) => s.startsWith("html.ui-abotix:not(.theme-light) "))).toBe(true);
  });
});
