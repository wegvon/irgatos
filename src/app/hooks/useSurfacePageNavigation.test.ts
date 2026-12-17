// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FLEET_HOME_EVENT, FLEET_MODE_KEY, requestOpenSurface } from "../../features/abotix/model/navigation";
import { useSurfacePageNavigation } from "./useSurfacePageNavigation";

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

/** Mounts the hook with every page setter mocked; returns the setters. */
async function mount() {
  const setters = Object.fromEntries(
    [
      "setFleetViewOpen", "setFilePickerOpen", "setSettingsOpen", "setSearchViewOpen",
      "setSearchViewFocusToken", "setInboxViewOpen", "setNotesViewOpen", "setAutomationsViewOpen",
      "setKanbanViewOpen", "setKanbanFocus", "setMailViewOpen", "setMailOpenTarget",
      "setIdeasViewOpen", "setFeedViewOpen",
    ].map((name) => [name, vi.fn()]),
  );
  function Probe() {
    useSurfacePageNavigation({ cancelWorkspaceNavigation: vi.fn(), fleetViewOpen: false, ...setters } as never);
    return null;
  }
  await act(async () => root.render(createElement(Probe)));
  return setters;
}

it("opens Mail, Notes and Fleet Home from the open-surface event", async () => {
  const setters = await mount();
  act(() => requestOpenSurface("mail"));
  expect(setters.setMailViewOpen).toHaveBeenCalledWith(true);
  act(() => requestOpenSurface("notes"));
  expect(setters.setNotesViewOpen).toHaveBeenCalledWith(true);

  localStorage.setItem(FLEET_MODE_KEY, "goals");
  const home = vi.fn();
  window.addEventListener(FLEET_HOME_EVENT, home);
  act(() => requestOpenSurface("fleet-home"));
  window.removeEventListener(FLEET_HOME_EVENT, home);
  expect(setters.setFleetViewOpen).toHaveBeenCalledWith(true);
  expect(localStorage.getItem(FLEET_MODE_KEY)).toBe("home");
  expect(home).toHaveBeenCalledOnce();
});
