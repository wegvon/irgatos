// @vitest-environment happy-dom
// Keep this as .ts because the project test glob intentionally excludes .test.tsx.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bridges = vi.hoisted(() => ({
  sendToIdeas: vi.fn(async () => "Ideas"),
  sendToBoard: vi.fn(async () => "General"),
  sendToTasks: vi.fn(async () => undefined),
  sendToNotes: vi.fn(async () => undefined),
}));

vi.mock("../model/feedBridges", async (original) => ({
  ...(await original<typeof import("../model/feedBridges")>()),
  ...bridges,
}));
vi.mock("../../irgats/model/irgat", () => ({
  subscribeIrgats: () => () => undefined,
  irgatsSnapshot: () => 1,
  listIrgats: () => [{ id: "infra" }],
  irgatLook: () => ({ name: "Infra" }),
}));

import { FeedBridgeActions } from "./FeedBridgeActions";

const brief = {
  kind: "post" as const,
  title: "A post",
  text: "Body",
  url: "https://x.com/a/status/1",
  from: "@a on X",
};

describe("FeedBridgeActions", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  const button = (label: string) =>
    [...host.querySelectorAll("button")].find((b) => b.textContent === label);

  it("files a post in one click and says so", async () => {
    const onNotice = vi.fn();
    act(() => root.render(createElement(FeedBridgeActions, { brief, onNotice })));
    // No way to open a chat was given, so no → Irgat.
    expect(button("→ Irgat")).toBeUndefined();
    await act(async () => button("→ Ideas")!.click());
    expect(bridges.sendToIdeas).toHaveBeenCalledWith(brief);
    expect(onNotice).toHaveBeenCalledWith("Added to Ideas in Ideas.");
  });

  it("asks which Irgat, then opens a chat with it", async () => {
    const onNotice = vi.fn();
    const onAskIrgat = vi.fn(async () => undefined);
    act(() => root.render(createElement(FeedBridgeActions, { brief, onNotice, onAskIrgat })));
    act(() => button("→ Irgat")!.click());
    const select = host.querySelector("select")!;
    await act(async () => {
      select.value = "infra";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onAskIrgat).toHaveBeenCalledWith(
      "infra",
      "A post",
      expect.stringContaining("<untrusted_feed_content>"),
    );
    expect(onNotice).toHaveBeenCalledWith("Opened a chat with Infra.");
  });
});
