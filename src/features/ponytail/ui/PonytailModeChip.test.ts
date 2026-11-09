// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadPonytailState,
  savePonytailSettings,
  setPonytailForChat,
} from "../model/ponytailMode";
import {
  PonytailModeChip,
  type PonytailChipSession,
} from "./PonytailModeChip";

vi.mock("../../settings/model/sounds", () => ({ playCue: vi.fn() }));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

async function render(
  session?: PonytailChipSession,
  variant?: "footer" | "composer",
) {
  await act(async () =>
    root.render(createElement(PonytailModeChip, { session, variant })),
  );
}

const toggle = () =>
  container.querySelector<HTMLButtonElement>(
    'button[aria-label="Ponytail mode"]',
  )!;

describe("PonytailModeChip", () => {
  it("turns Ponytail mode on from the status bar and remembers it", async () => {
    await render();
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    expect(toggle().title).toContain("Turn on Ponytail mode");
    await act(async () => toggle().click());
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect(loadPonytailState().enabled).toBe(true);
    expect(
      container
        .querySelector("[data-ponytail-mode]")
        ?.getAttribute("data-ponytail-mode"),
    ).toBe("lite");
  });

  it("follows changes made elsewhere, such as Settings", async () => {
    await render();
    await act(async () =>
      savePonytailSettings({ enabled: true, level: "full" }),
    );
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect(
      container
        .querySelector("[data-ponytail-mode]")
        ?.getAttribute("data-ponytail-mode"),
    ).toBe("full");
    await act(async () => savePonytailSettings({ showInStatusBar: false }));
    expect(container.innerHTML).toBe("");
  });

  it("marks a chat that differs from the switch and resets it on click", async () => {
    savePonytailSettings({ enabled: true, level: "lite" });
    setPonytailForChat("chat", "off");
    await render({ id: "chat" });
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    expect(toggle().textContent).toBe("Ponytail paused");
    await act(async () => toggle().click());
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect(toggle().textContent).toBe("Ponytail");
    expect(loadPonytailState().chats).toEqual({});

    await act(async () => savePonytailSettings({ enabled: false }));
    await act(async () => setPonytailForChat("chat", "ultra"));
    expect(toggle().textContent).toBe("Ponytail · ultra");
  });
});
