import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => path,
  invoke: vi.fn().mockResolvedValue(undefined),
}));
import { hslToRgb } from "../../../shared/lib/colorUtils";
import { readIndexCss } from "../../../styles/readIndexCss";
import {
  THEME_DARK_LIGHTNESS_DEFAULT,
  THEME_PALETTE_DEFAULT,
  THEME_PALETTE_LABELS,
  THEME_PALETTE_SWATCHES,
  THEME_PALETTES,
} from "./appearance";

// Palette values live in index.css, the boot splash in index.html and the
// Settings swatches. These tests keep the three copies in step.
const css = readIndexCss();
const html = readFileSync(new URL("../../../../index.html", import.meta.url), "utf8");
const studio = readFileSync(new URL("../../../styles/studio.css", import.meta.url), "utf8");
const LIGHT_BACKGROUND = 95;

function rule(source: string, selector: string): Record<string, string> {
  const start = source.indexOf(`${selector} {`);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  const body = source.slice(start, source.indexOf("}", start));
  return Object.fromEntries(
    [...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [
      name,
      value.trim(),
    ]),
  );
}

function hex(hue: number, saturation: number, lightness: number) {
  const { r, g, b } = hslToRgb(hue, saturation, lightness);
  return `#${[r, g, b].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

function hslHex(value: string) {
  const [hue, saturation, lightness] = value
    .match(/hsl\(([\d.]+) ([\d.]+)% ([\d.]+)%\)/)!
    .slice(1)
    .map(Number);
  return hex(hue, saturation, lightness);
}

const others = THEME_PALETTES.filter((id) => id !== THEME_PALETTE_DEFAULT);

describe("colour palettes", () => {
  it.each(others)("%s swatches match index.css", (id) => {
    const dark = rule(css, `html.palette-${id}:not(.theme-light):not(.has-theme-tint)`);
    const darkInk = rule(css, `html.palette-${id}:not(.theme-light)`);
    const light = rule(css, `html.theme-light.palette-${id}:not(.has-theme-tint)`);
    const lightInk = rule(css, `html.theme-light.palette-${id}`);
    const swatch = THEME_PALETTE_SWATCHES[id];

    expect(swatch.dark.background).toBe(
      hex(
        Number(dark["--surface-hue"]),
        parseFloat(dark["--surface-saturation"]),
        parseFloat(dark["--background-lightness"] ?? `${THEME_DARK_LIGHTNESS_DEFAULT}`),
      ),
    );
    expect(swatch.dark.accent).toBe(hslHex(darkInk["--color-accent"]));
    expect(swatch.light.background).toBe(
      hex(
        Number(light["--surface-hue"]),
        parseFloat(light["--surface-saturation"]),
        parseFloat(light["--background-lightness"] ?? `${LIGHT_BACKGROUND}`),
      ),
    );
    expect(swatch.light.accent).toBe(hslHex(lightInk["--color-accent"]));
  });

  it.each(others)("%s boot splash matches index.css", (id) => {
    for (const selector of [
      `html.palette-${id}:not(.theme-light):not(.has-theme-tint)`,
      `html.theme-light.palette-${id}:not(.has-theme-tint)`,
    ]) {
      const fromCss = rule(css, selector);
      const fromHtml = rule(html, selector);
      for (const name of [
        "--surface-hue",
        "--surface-saturation",
        "--background-lightness",
      ]) {
        expect(fromHtml[name], `${selector} ${name}`).toBe(fromCss[name]);
      }
    }
  });

  it("boot script knows every palette", () => {
    const list = html.match(/\[([^\]]*)\]\.indexOf\(palette\)/)![1];
    expect(JSON.parse(`[${list}]`)).toEqual(others);
  });
});

const EMBER_DARK = "html.palette-ember:not(.theme-light):not(.has-theme-tint)";
const EMBER_DARK_INK = "html.palette-ember:not(.theme-light)";
const EMBER_LIGHT = "html.theme-light.palette-ember:not(.has-theme-tint)";
const EMBER_LIGHT_INK = "html.theme-light.palette-ember";

describe("Ember palette", () => {
  it("is the last built-in palette, labelled Ember", () => {
    expect(THEME_PALETTES.at(-1)).toBe("ember");
    expect(THEME_PALETTE_LABELS.ember).toBe("Ember");
  });

  it("shows warm obsidian and vellum swatches with its ember accents", () => {
    expect(THEME_PALETTE_SWATCHES.ember).toEqual({
      dark: { background: "#151110", accent: "#e07850" },
      light: { background: "#faf8f5", accent: "#c95d38" },
    });
  });

  it("names its dark surface tiers and ink", () => {
    expect(rule(css, EMBER_DARK)).toMatchObject({
      "--color-content": "#eae8e6",
      "--palette-panel": "#1a1716",
      "--palette-card": "#201e1c",
      "--palette-active": "#252220",
      "--palette-border": "#2a2827",
      "--palette-muted": "#a8a5a3",
    });
    expect(rule(css, EMBER_DARK_INK)).toMatchObject({
      "--palette-success": "#00c950",
      "--palette-warning": "#e5c07b",
      "--palette-danger": "#cc4444",
    });
  });

  it("names its light surface tiers and ink", () => {
    expect(rule(css, EMBER_LIGHT)).toMatchObject({
      "--color-content": "#1c1917",
      "--palette-panel": "#f3efe9",
      "--palette-card": "#ffffff",
      "--palette-border": "#e5e0d8",
    });
    expect(hslHex(rule(css, EMBER_LIGHT_INK)["--color-accent"])).toBe("#c95d38");
  });

  it("steps its surfaces aside for a user tint but keeps its accent", () => {
    for (const ink of [rule(css, EMBER_DARK_INK), rule(css, EMBER_LIGHT_INK)]) {
      expect(ink["--color-accent"]).toBeDefined();
      for (const name of Object.keys(ink)) {
        expect(name, name).not.toMatch(/^--(surface-|palette-(panel|card|active|border|muted))/);
      }
    }
  });

  it("only names tiers that the Studio interface reads", () => {
    const named = new Set(
      [EMBER_DARK, EMBER_DARK_INK, EMBER_LIGHT, EMBER_LIGHT_INK].flatMap((selector) =>
        Object.keys(rule(css, selector)).filter((name) => name.startsWith("--palette-")),
      ),
    );
    expect(named.size).toBeGreaterThan(0);
    for (const name of named) {
      expect(studio, name).toMatch(new RegExp(`var\\(\\s*${name},`));
    }
  });
});

