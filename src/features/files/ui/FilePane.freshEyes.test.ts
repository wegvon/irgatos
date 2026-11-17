// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { newEditorPane, newPlanTab } from "../../workspace/model/layout";
import { newSession } from "../../sessions/model/session";
import { registerMainIrgatAsk } from "../../irgats/model/mainIrgatAsk";
import { FilePane } from "./FilePane";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => "/tmp/irgatos-handoff/handoff-fresh-eyes-b1.md"),
  isTauri: () => false,
  convertFileSrc: (path: string) => path,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));

afterEach(() => {
  registerMainIrgatAsk(undefined);
  vi.unstubAllGlobals();
});

it("hands the plan to the main Irgat for a fresh-eyes review", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const asked: string[] = [];
  registerMainIrgatAsk(async (text) => {
    asked.push(text);
  });
  const session = {
    ...newSession("claude", "/work/shop"),
    blocks: [
      {
        id: "b1",
        role: "plan" as const,
        text: "1. Add a webhook queue.",
        plan: { status: "ready" as const },
      },
    ],
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const noop = () => {};
  const props: ComponentProps<typeof FilePane> = {
    pane: newEditorPane(newPlanTab(session.id, "b1", "Webhooks", "/work/shop")),
    focused: true,
    showTabs: false,
    dirtyFileIds: new Set(),
    fileErrorCounts: new Map(),
    sessions: [session as never],
    onFocus: noop,
    onSelectFile: noop,
    onCloseFile: noop,
    onCloseOtherFiles: noop,
    onDirtyChange: noop,
    onErrorCountChange: noop,
    onReorderFiles: noop,
    onOpenFile: noop,
    onUpdatePlan: noop,
    onBuildPlan: noop,
  };
  await act(async () => root.render(createElement(FilePane, props)));
  const button = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Fresh eyes"]',
  );
  expect(button).not.toBeNull();
  await act(async () => button!.click());
  expect(invoke).toHaveBeenCalledWith("write_handoff_transcript", {
    sessionId: "fresh-eyes-b1",
    content: "# Webhooks\n\n1. Add a webhook queue.",
  });
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain("/tmp/irgatos-handoff/handoff-fresh-eyes-b1.md");
  expect(asked[0]).toContain("Plan “Webhooks”");
  expect(
    container.querySelector('button[aria-label="Asistan is reviewing"]'),
  ).not.toBeNull();
  await act(async () => root.unmount());
  container.remove();
});
