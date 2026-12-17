// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => path,
  invoke: vi.fn().mockResolvedValue(undefined),
}));
import {
  ACCENT_COLOR_DEFAULT,
  CHAT_BACKGROUND_OPACITY_DEFAULT,
  CHAT_BACKGROUND_SCOPE_DEFAULT,
  loadChatBackgroundOpacity,
  loadAccentColor,
  loadChatBackgroundPath,
  loadChatBackgroundScope,
  loadNewThreadBackgroundEffect,
  loadTranscriptLayout,
  saveChatBackgroundOpacity,
  saveAccentColor,
  saveChatBackgroundPath,
  saveChatBackgroundScope,
  saveNewThreadBackgroundEffect,
  saveTranscriptLayout,
  TRANSCRIPT_LAYOUT_DEFAULT,
  loadTranscriptAnchor,
  saveTranscriptAnchor,
  TRANSCRIPT_ANCHOR_DEFAULT,
  loadShowExcludedFiles,
  saveShowExcludedFiles,
  SHOW_EXCLUDED_FILES_DEFAULT,
  loadThemePreference,
  loadThemeDarkLightness,
  saveThemeDarkLightness,
  saveThemePreference,
  resolveColorScheme,
  THEME_PREFERENCE_DEFAULT,
  THEME_DARK_LIGHTNESS_DEFAULT,
  NEW_THREAD_BACKGROUND_EFFECT_DEFAULT,
  DIFF_PALETTE_DEFAULT,
  applyDiffPalette,
  applyInterfaceStyle,
  INTERFACE_STYLES,
  interfaceStyleIsAbotix,
  interfaceStyleIsStudio,
  interfaceStyleIsV2,
  loadInterfaceStyle,
  saveInterfaceStyle,
  subscribeInterfaceStyle,
  THEME_COLORS_CHANGE_EVENT,
  THEME_PALETTE_DEFAULT,
  THEME_PALETTE_SWATCHES,
  THEME_PALETTES,
  applyThemePalette,
  applyThemeTint,
  loadThemePalette,
  saveThemePalette,
  loadDiffPalette,
  saveDiffPalette,
  initAppearance,
  isLightScheme,
  isWorkspaceHeaderTab,
  reorderWorkspaceHeaderTabs,
  workspaceHeaderTabs,
} from "./appearance";

const KEY = "irgat.transcriptLayout";
const ACCENT_COLOR_KEY = "irgat.accentColor";
const SCHEME_KEY = "irgat.colorScheme";
const ANCHOR_KEY = "irgat.transcriptAnchor";
const SHOW_EXCLUDED_FILES_KEY = "irgat.showExcludedFiles";
const CHAT_BACKGROUND_PATH_KEY = "irgat.chatBackgroundPath";
const CHAT_BACKGROUND_OPACITY_KEY = "irgat.chatBackgroundOpacity";
const CHAT_BACKGROUND_SCOPE_KEY = "irgat.chatBackgroundScope";
const NEW_THREAD_BACKGROUND_EFFECT_KEY = "irgat.newThreadBackgroundEffect";
const THEME_DARK_LIGHTNESS_KEY = "irgat.themeDarkLightness";
const DIFF_PALETTE_KEY = "irgat.diffPalette";
const PALETTE_KEY = "irgat.palette";
const INTERFACE_STYLE_KEY = "irgat.interfaceStyle";

function mockLocalStorage() {
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
    clear: () => {
      data.clear();
    },
    key: (index: number) => [...data.keys()][index] ?? null,
    get length() {
      return data.size;
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
  });
}

describe("workspace header tabs", () => {
  it("leaves Inbox and Artifacts to the navigation menu", () => {
    expect(isWorkspaceHeaderTab("artifacts")).toBe(false);
    expect(isWorkspaceHeaderTab("inbox")).toBe(false);
    expect(
      workspaceHeaderTabs(["sessions", "inbox", "files", "changes", "artifacts"]),
    ).toEqual(["sessions", "files", "changes"]);
  });

  it("reorders the header row without moving menu panels", () => {
    expect(
      reorderWorkspaceHeaderTabs(
        ["sessions", "inbox", "files", "artifacts", "changes"],
        ["changes", "sessions", "files"],
      ),
    ).toEqual(["changes", "inbox", "sessions", "artifacts", "files"]);
  });
});

describe("accent color setting", () => {
  beforeEach(mockLocalStorage);
  afterEach(() => {
    localStorage.removeItem(ACCENT_COLOR_KEY);
  });

  it("defaults to the original neutral appearance", () => {
    expect(ACCENT_COLOR_DEFAULT).toBeNull();
    expect(loadAccentColor()).toBeNull();
  });

  it("persists normalized hex colors and clears default or invalid values", () => {
    saveAccentColor("#AABBCC");
    expect(localStorage.getItem(ACCENT_COLOR_KEY)).toBe("#aabbcc");
    expect(loadAccentColor()).toBe("#aabbcc");

    saveAccentColor(ACCENT_COLOR_DEFAULT);
    expect(localStorage.getItem(ACCENT_COLOR_KEY)).toBeNull();

    saveAccentColor("tomato");
    expect(localStorage.getItem(ACCENT_COLOR_KEY)).toBeNull();
    expect(loadAccentColor()).toBeNull();
  });
});

describe("transcript layout setting", () => {
  beforeEach(mockLocalStorage);
  afterEach(() => {
    localStorage.removeItem(KEY);
  });

  it("defaults to chat", () => {
    expect(TRANSCRIPT_LAYOUT_DEFAULT).toBe("chat");
    expect(loadTranscriptLayout()).toBe("chat");
  });

  it("persists an explicit full width layout", () => {
    saveTranscriptLayout("full");
    expect(localStorage.getItem(KEY)).toBe("full");
    expect(loadTranscriptLayout()).toBe("full");
    saveTranscriptLayout("chat");
    expect(loadTranscriptLayout()).toBe("chat");
  });

  it("ignores unknown stored values", () => {
    localStorage.setItem(KEY, "bubbles");
    expect(loadTranscriptLayout()).toBe("chat");
  });
});

describe("transcript prompt-to-top setting", () => {
  beforeEach(mockLocalStorage);
  afterEach(() => {
    localStorage.removeItem(ANCHOR_KEY);
  });

  it("defaults to on", () => {
    expect(TRANSCRIPT_ANCHOR_DEFAULT).toBe(true);
    expect(loadTranscriptAnchor()).toBe(true);
  });

  it("persists across loads", () => {
    saveTranscriptAnchor(true);
    expect(loadTranscriptAnchor()).toBe(true);
    saveTranscriptAnchor(false);
    expect(loadTranscriptAnchor()).toBe(false);
  });
});

describe("show excluded files setting", () => {
  beforeEach(mockLocalStorage);
  afterEach(() => {
    localStorage.removeItem(SHOW_EXCLUDED_FILES_KEY);
  });

  it("defaults to off", () => {
    expect(SHOW_EXCLUDED_FILES_DEFAULT).toBe(false);
    expect(loadShowExcludedFiles()).toBe(false);
  });

  it("persists across loads", () => {
    saveShowExcludedFiles(true);
    expect(loadShowExcludedFiles()).toBe(true);
    saveShowExcludedFiles(false);
    expect(loadShowExcludedFiles()).toBe(false);
  });
});

describe("diff palette setting", () => {
  beforeEach(mockLocalStorage);
  afterEach(() => {
    localStorage.removeItem(DIFF_PALETTE_KEY);
  });

  it("defaults, persists, and validates the palette", () => {
    expect(DIFF_PALETTE_DEFAULT).toBe("default");
    expect(loadDiffPalette()).toBe("default");
    saveDiffPalette("colorblind");
    expect(loadDiffPalette()).toBe("colorblind");
    saveDiffPalette("high-contrast");
    expect(loadDiffPalette()).toBe("high-contrast");
    saveDiffPalette("default");
    expect(localStorage.getItem(DIFF_PALETTE_KEY)).toBe("default");
    localStorage.setItem(DIFF_PALETTE_KEY, "rainbow");
    expect(loadDiffPalette()).toBe(DIFF_PALETTE_DEFAULT);
  });
});

describe("diff palette classes", () => {
  const COLORBLIND = "diff-palette-colorblind";
  const HIGH_CONTRAST = "diff-palette-high-contrast";
  const classes = () => document.documentElement.classList;

  beforeEach(() => {
    document.documentElement.className = "";
  });

  it("sets only the colorblind class", () => {
    classes().add(HIGH_CONTRAST);
    applyDiffPalette("colorblind");
    expect(classes().contains(COLORBLIND)).toBe(true);
    expect(classes().contains(HIGH_CONTRAST)).toBe(false);
  });

  it("sets only the high-contrast class", () => {
    classes().add(COLORBLIND);
    applyDiffPalette("high-contrast");
    expect(classes().contains(HIGH_CONTRAST)).toBe(true);
    expect(classes().contains(COLORBLIND)).toBe(false);
  });

  it("clears both classes for the default palette", () => {
    classes().add(COLORBLIND, HIGH_CONTRAST, "theme-light");
    applyDiffPalette("default");
    expect(classes().contains(COLORBLIND)).toBe(false);
    expect(classes().contains(HIGH_CONTRAST)).toBe(false);
    expect(classes().contains("theme-light")).toBe(true);
  });
});

describe("colour palette setting", () => {
  beforeEach(mockLocalStorage);
  afterEach(() => {
    localStorage.removeItem(PALETTE_KEY);
  });

  it("defaults, persists, and validates the palette", () => {
    expect(THEME_PALETTE_DEFAULT).toBe("paper");
    expect(loadThemePalette()).toBe("paper");
    saveThemePalette("sage");
    expect(loadThemePalette()).toBe("sage");
    saveThemePalette("claude");
    expect(localStorage.getItem(PALETTE_KEY)).toBe("claude");
    saveThemePalette("ember");
    expect(loadThemePalette()).toBe("ember");
    localStorage.setItem(PALETTE_KEY, "neon");
    expect(loadThemePalette()).toBe(THEME_PALETTE_DEFAULT);
  });

  it("has a light and a dark swatch for every palette", () => {
    for (const palette of THEME_PALETTES) {
      for (const scheme of ["light", "dark"] as const) {
        const swatch = THEME_PALETTE_SWATCHES[palette][scheme];
        expect(swatch.background).toMatch(/^#[\da-f]{6}$/);
        expect(swatch.accent).toMatch(/^#[\da-f]{6}$/);
      }
    }
  });
});

describe("colour palette classes", () => {
  const classes = () => document.documentElement.classList;

  beforeEach(() => {
    document.documentElement.className = "";
  });

  it("sets one palette class and leaves the theme classes alone", () => {
    classes().add("theme-light", "has-theme-tint", "palette-rose");
    applyThemePalette("sea");
    expect(classes().contains("palette-sea")).toBe(true);
    expect(classes().contains("palette-rose")).toBe(false);
    expect(classes().contains("theme-light")).toBe(true);
    expect(classes().contains("has-theme-tint")).toBe(true);
  });

  it("swaps a built-in palette for Ember and back", () => {
    applyThemePalette("claude");
    applyThemePalette("ember");
    expect(classes().contains("palette-ember")).toBe(true);
    expect(classes().contains("palette-claude")).toBe(false);
    applyThemePalette("sage");
    expect(classes().contains("palette-ember")).toBe(false);
  });

  it("uses no class for the default paper palette", () => {
    classes().add("palette-lavender");
    applyThemePalette("paper");
    expect(
      [...classes()].filter((name) => name.startsWith("palette-")),
    ).toEqual([]);
  });

  it("does not touch the diff palette classes", () => {
    classes().add("diff-palette-colorblind");
    applyThemePalette("sage");
    applyThemePalette("paper");
    expect(classes().contains("diff-palette-colorblind")).toBe(true);
  });

  it("tells colour readers when the palette or tint changes", () => {
    const heard = vi.fn();
    window.addEventListener(THEME_COLORS_CHANGE_EVENT, heard);
    applyThemePalette("rose");
    applyThemeTint(200, 30);
    window.removeEventListener(THEME_COLORS_CHANGE_EVENT, heard);
    expect(heard).toHaveBeenCalledTimes(2);
  });
});

describe("interface style", () => {
  afterEach(() => {
    document.documentElement.className = "";
    localStorage.removeItem("irgat.interfaceStyle");
  });

  it("is classic until v2 is saved", () => {
    expect(loadInterfaceStyle()).toBe("classic");
    saveInterfaceStyle("v2");
    expect(loadInterfaceStyle()).toBe("v2");
  });

  it("reads anything unknown as classic", () => {
    localStorage.setItem("irgat.interfaceStyle", "v3");
    expect(loadInterfaceStyle()).toBe("classic");
  });

  it("turns the ui-v2 class on and off and leaves other classes alone", () => {
    document.documentElement.classList.add("theme-light");
    applyInterfaceStyle("v2");
    expect(interfaceStyleIsV2()).toBe(true);
    applyInterfaceStyle("classic");
    expect(interfaceStyleIsV2()).toBe(false);
    expect(document.documentElement.classList.contains("theme-light")).toBe(
      true,
    );
  });

  it("tells subscribers about a change until they unsubscribe", () => {
    const onChange = vi.fn();
    const unsubscribe = subscribeInterfaceStyle(onChange);
    applyInterfaceStyle("v2");
    expect(onChange).toHaveBeenCalledTimes(1);
    unsubscribe();
    applyInterfaceStyle("classic");
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("offers Classic, v2, Studio and Abotix, in that order", () => {
    expect(INTERFACE_STYLES).toEqual(["classic", "v2", "studio", "abotix"]);
  });

  it("keeps a saved Abotix style and turns ui-abotix on alone", () => {
    const classes = document.documentElement.classList;
    classes.add("theme-light", "palette-ember");
    saveInterfaceStyle("abotix");
    expect(loadInterfaceStyle()).toBe("abotix");
    applyInterfaceStyle("abotix");
    expect(interfaceStyleIsAbotix()).toBe(true);
    expect(interfaceStyleIsStudio()).toBe(false);
    expect(interfaceStyleIsV2()).toBe(false);
    applyInterfaceStyle("studio");
    expect(interfaceStyleIsAbotix()).toBe(false);
    applyInterfaceStyle("classic");
    expect(classes.contains("ui-abotix")).toBe(false);
    expect(classes.contains("theme-light")).toBe(true);
    expect(classes.contains("palette-ember")).toBe(true);
  });

  it("keeps a saved Studio style", () => {
    saveInterfaceStyle("studio");
    expect(localStorage.getItem(INTERFACE_STYLE_KEY)).toBe("studio");
    expect(loadInterfaceStyle()).toBe("studio");
    saveInterfaceStyle("classic");
    expect(loadInterfaceStyle()).toBe("classic");
  });

  it("turns ui-studio on alone and hands over cleanly between looks", () => {
    const classes = document.documentElement.classList;
    classes.add("theme-light", "palette-ember", "has-native-glass");
    applyInterfaceStyle("studio");
    expect(interfaceStyleIsStudio()).toBe(true);
    expect(interfaceStyleIsV2()).toBe(false);
    applyInterfaceStyle("v2");
    expect(interfaceStyleIsV2()).toBe(true);
    expect(interfaceStyleIsStudio()).toBe(false);
    applyInterfaceStyle("studio");
    expect(classes.contains("ui-v2")).toBe(false);
    applyInterfaceStyle("classic");
    expect(classes.contains("ui-studio")).toBe(false);
    expect(classes.contains("ui-v2")).toBe(false);
    for (const kept of ["theme-light", "palette-ember", "has-native-glass"]) {
      expect(classes.contains(kept)).toBe(true);
    }
  });

  it("tells subscribers when Studio turns on", () => {
    const onChange = vi.fn();
    const unsubscribe = subscribeInterfaceStyle(onChange);
    applyInterfaceStyle("studio");
    unsubscribe();
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("is turned on by the boot script for every look but Classic", () => {
    const html = readFileSync("index.html", "utf8");
    const looks = [...html.matchAll(/interfaceStyle === "(\w+)"/g)].map(
      ([, look]) => look,
    );
    expect(looks).toEqual(INTERFACE_STYLES.filter((look) => look !== "classic"));
    expect(html).toContain('root.classList.add("ui-" + interfaceStyle)');
  });
});

/** Every selector in a stylesheet, outside @keyframes. */
function selectorsOf(source: string): string[] {
  const css = source.replace(/\/\*[\s\S]*?\*\//g, "");
  const selectors: string[] = [];
  let depth = 0;
  let start = 0;
  let skipUntil = -1;
  for (let at = 0; at < css.length; at++) {
    const char = css[at];
    if (char === "{") {
      const prelude = css.slice(start, at).trim();
      if (skipUntil < 0) {
        if (prelude.startsWith("@keyframes")) skipUntil = depth;
        else if (!prelude.startsWith("@")) selectors.push(...splitList(prelude));
      }
      depth++;
      start = at + 1;
    } else if (char === "}") {
      depth--;
      start = at + 1;
      if (depth === skipUntil) skipUntil = -1;
    } else if (char === ";") {
      start = at + 1;
    }
  }
  return selectors;
}

/** Splits a selector list on its top-level commas only. */
function splitList(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let at = 0; at < list.length; at++) {
    if (list[at] === "(") depth++;
    else if (list[at] === ")") depth--;
    else if (list[at] === "," && depth === 0) {
      parts.push(list.slice(start, at));
      start = at + 1;
    }
  }
  parts.push(list.slice(start));
  return parts.map((part) => part.replace(/\s+/g, " ").trim());
}

describe("abotix.css", () => {
  const abotix = readFileSync("src/styles/abotix.css", "utf8");
  const index = readFileSync("src/styles/index.css", "utf8");

  it("keeps every rule behind html.ui-abotix", () => {
    const selectors = selectorsOf(abotix);
    expect(selectors.length).toBeGreaterThan(40);
    for (const selector of selectors) {
      expect(selector, selector).toMatch(/^html\.ui-abotix(?![\w-])/);
    }
  });

  it("styles both the light and the dark scheme", () => {
    const selectors = selectorsOf(abotix);
    expect(selectors.some((s) => s.startsWith("html.ui-abotix.theme-light"))).toBe(true);
    expect(selectors.some((s) => s.startsWith("html.ui-abotix:not(.theme-light)"))).toBe(true);
  });

  it("is imported by index.css right after studio.css", () => {
    expect(index).toMatch(
      /@import "\.\/studio\.css";\s*@import "\.\/abotix\.css";/,
    );
  });
});

describe("studio.css", () => {
  const studio = readFileSync("src/styles/studio.css", "utf8");
  const index = readFileSync("src/styles/index.css", "utf8");

  it("keeps every rule behind html.ui-studio", () => {
    const selectors = selectorsOf(studio);
    expect(selectors.length).toBeGreaterThan(50);
    for (const selector of selectors) {
      expect(selector, selector).toMatch(/^html\.ui-studio(?![\w-])/);
    }
  });

  it("is imported by index.css right after v2.css", () => {
    expect(index).toMatch(
      /@import "\.\/v2\.css";\s*@import "\.\/studio\.css";/,
    );
  });

  it("animates nothing but transform and opacity in a loop", () => {
    const keyframes = [...studio.matchAll(/@keyframes[^{]+\{([\s\S]*?)\n\}/g)];
    expect(keyframes.length).toBeGreaterThan(0);
    for (const [, body] of keyframes) {
      const properties = [...body.matchAll(/([\w-]+):/g)].map(([, name]) => name);
      expect(new Set(properties)).toEqual(new Set(["opacity", "transform"]));
    }
  });
});

describe("chat background setting", () => {
  beforeEach(mockLocalStorage);
  afterEach(() => {
    localStorage.removeItem(CHAT_BACKGROUND_PATH_KEY);
    localStorage.removeItem(CHAT_BACKGROUND_OPACITY_KEY);
    localStorage.removeItem(CHAT_BACKGROUND_SCOPE_KEY);
    localStorage.removeItem(NEW_THREAD_BACKGROUND_EFFECT_KEY);
  });

  it("stores and clears the app-owned background path", () => {
    expect(loadChatBackgroundPath()).toBeNull();
    saveChatBackgroundPath("/app-data/backgrounds/chat-background.webp");
    expect(loadChatBackgroundPath()).toBe(
      "/app-data/backgrounds/chat-background.webp",
    );
    saveChatBackgroundPath(null);
    expect(loadChatBackgroundPath()).toBeNull();
  });

  it("defaults and clamps background visibility", () => {
    expect(loadChatBackgroundOpacity()).toBe(CHAT_BACKGROUND_OPACITY_DEFAULT);
    saveChatBackgroundOpacity(1);
    expect(loadChatBackgroundOpacity()).toBe(0.65);
    saveChatBackgroundOpacity(0);
    expect(loadChatBackgroundOpacity()).toBe(0.05);
  });

  it("persists where the background is shown", () => {
    expect(loadChatBackgroundScope()).toBe(CHAT_BACKGROUND_SCOPE_DEFAULT);
    saveChatBackgroundScope("empty");
    expect(loadChatBackgroundScope()).toBe("empty");
    saveChatBackgroundScope("all");
    expect(loadChatBackgroundScope()).toBe("all");
    localStorage.setItem(CHAT_BACKGROUND_SCOPE_KEY, "transcript");
    expect(loadChatBackgroundScope()).toBe(CHAT_BACKGROUND_SCOPE_DEFAULT);
  });

  it("defaults, persists, and validates the new-thread background effect", () => {
    expect(loadNewThreadBackgroundEffect()).toBe(
      NEW_THREAD_BACKGROUND_EFFECT_DEFAULT,
    );
    for (const effect of [
      "none",
      "dither",
      "ascii",
      "halftone",
      "scanlines",
      "gradient-blur",
    ] as const) {
      saveNewThreadBackgroundEffect(effect);
      expect(loadNewThreadBackgroundEffect()).toBe(effect);
    }
    localStorage.setItem(NEW_THREAD_BACKGROUND_EFFECT_KEY, "blur");
    expect(loadNewThreadBackgroundEffect()).toBe(
      NEW_THREAD_BACKGROUND_EFFECT_DEFAULT,
    );
  });
});

describe("theme changes from another window", () => {
  beforeEach(mockLocalStorage);
  afterEach(() => {
    localStorage.clear();
    document.documentElement.className = "";
    document.documentElement.removeAttribute("style");
  });

  function changeInOtherWindow(key: string, value: string) {
    localStorage.setItem(key, value);
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: value }));
  }

  it("applies a scheme change saved by another window", () => {
    saveThemePreference("light");
    initAppearance();
    expect(isLightScheme()).toBe(true);

    changeInOtherWindow(SCHEME_KEY, "dark");

    expect(isLightScheme()).toBe(false);
  });

  it("applies a palette change saved by another window", () => {
    initAppearance();
    expect(document.documentElement.classList.contains("palette-sage")).toBe(
      false,
    );

    changeInOtherWindow(PALETTE_KEY, "sage");

    expect(document.documentElement.classList.contains("palette-sage")).toBe(
      true,
    );
  });

  it("applies an interface style saved by another window", () => {
    initAppearance();
    expect(document.documentElement.classList.contains("ui-studio")).toBe(
      false,
    );

    changeInOtherWindow(INTERFACE_STYLE_KEY, "studio");

    expect(document.documentElement.classList.contains("ui-studio")).toBe(
      true,
    );
  });

  it("applies an accent change saved by another window", () => {
    initAppearance();

    changeInOtherWindow(ACCENT_COLOR_KEY, "#ff0000");

    expect(
      document.documentElement.style.getPropertyValue("--user-accent-color"),
    ).toBe("#ff0000");
  });
});

function mockSystemScheme(scheme: "dark" | "light") {
  Object.defineProperty(globalThis, "window", {
    value: {
      matchMedia: (query: string) => ({
        matches: query.includes("light") && scheme === "light",
      }),
    },
    configurable: true,
  });
}

describe("theme preference setting", () => {
  beforeEach(mockLocalStorage);
  afterEach(() => {
    localStorage.removeItem(SCHEME_KEY);
    Reflect.deleteProperty(globalThis, "window");
  });

  it("defaults to dark", () => {
    expect(THEME_PREFERENCE_DEFAULT).toBe("dark");
    expect(loadThemePreference()).toBe("dark");
  });

  it("persists each preference", () => {
    for (const value of ["system", "light", "dark"] as const) {
      saveThemePreference(value);
      expect(localStorage.getItem(SCHEME_KEY)).toBe(value);
      expect(loadThemePreference()).toBe(value);
    }
  });

  it("ignores unknown stored values", () => {
    localStorage.setItem(SCHEME_KEY, "solarized");
    expect(loadThemePreference()).toBe(THEME_PREFERENCE_DEFAULT);
  });

  it("resolves system against the OS appearance", () => {
    mockSystemScheme("light");
    expect(resolveColorScheme("system")).toBe("light");
    mockSystemScheme("dark");
    expect(resolveColorScheme("system")).toBe("dark");
  });

  it("keeps explicit picks regardless of the OS appearance", () => {
    mockSystemScheme("light");
    expect(resolveColorScheme("dark")).toBe("dark");
    mockSystemScheme("dark");
    expect(resolveColorScheme("light")).toBe("light");
  });

  it("falls back to dark without matchMedia", () => {
    expect(resolveColorScheme("system")).toBe("dark");
  });
});

describe("dark theme lightness setting", () => {
  beforeEach(mockLocalStorage);
  afterEach(() => {
    localStorage.removeItem(THEME_DARK_LIGHTNESS_KEY);
  });

  it("defaults to the existing dark background lightness", () => {
    expect(THEME_DARK_LIGHTNESS_DEFAULT).toBe(9);
    expect(loadThemeDarkLightness()).toBe(9);
  });

  it("persists true black and clamps overly light values", () => {
    saveThemeDarkLightness(0);
    expect(loadThemeDarkLightness()).toBe(0);
    saveThemeDarkLightness(100);
    expect(loadThemeDarkLightness()).toBe(30);
  });
});
