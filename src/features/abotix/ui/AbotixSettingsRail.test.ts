// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { settingsSectionsByGroup } from "../../settings/model/settings";
import { AbotixSettingsRail } from "./AbotixSettingsRail";

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const rows = () => [...container.querySelectorAll<HTMLButtonElement>("[data-abx-settings-section]")];
const filter = () => container.querySelector<HTMLInputElement>('input[aria-label="Filter settings pages"]')!;

async function render(section = "appearance" as const) {
  const props = { section, onSelect: vi.fn(), onClose: vi.fn() };
  await act(async () => root.render(createElement(AbotixSettingsRail, props)));
  return props;
}

function type(value: string) {
  const input = filter();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("AbotixSettingsRail", () => {
  it("lists every Settings page in its groups and marks the open one", async () => {
    await render();
    const all = settingsSectionsByGroup().flatMap((group) => group.sections.map((item) => item.id));
    expect(rows().map((row) => row.dataset.abxSettingsSection)).toEqual(all);
    const current = rows().filter((row) => row.getAttribute("aria-current"));
    expect(current.map((row) => row.dataset.abxSettingsSection)).toEqual(["appearance"]);
  });

  it("opens a page on a click and goes back with Back", async () => {
    const props = await render();
    act(() => rows().find((row) => row.dataset.abxSettingsSection === "voice")!.click());
    expect(props.onSelect).toHaveBeenCalledWith("voice");
    act(() => container.querySelector<HTMLButtonElement>("[data-abx-settings-back]")!.click());
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it("filters the pages by name or by a setting on them, and Enter opens the first", async () => {
    const props = await render();
    type("vault");
    expect(rows().map((row) => row.dataset.abxSettingsSection)).toContain("secrets");
    expect(rows().length).toBeLessThan(settingsSectionsByGroup().flatMap((g) => g.sections).length);
    act(() => {
      filter().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(props.onSelect).toHaveBeenCalledWith(rows()[0].dataset.abxSettingsSection);

    type("zzzz-nothing");
    expect(rows()).toHaveLength(0);
    expect(container.textContent).toContain("No matching settings");
  });
});
