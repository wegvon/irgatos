import { describe, expect, it, vi } from "vitest";
import {
  newSession,
  type Session,
} from "../../features/sessions/model/session";
import { irgatChatStates, irgatChatTitles } from "./useSidebarIrgats";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

const session = (id: string, fields: Partial<Session> = {}): Session => ({
  ...newSession("claude", "/repo"),
  id,
  ...fields,
});

describe("irgatChatStates", () => {
  it("ranks a question over running, running over unread", () => {
    const states = irgatChatStates(
      [
        session("asks", {
          busy: true,
          pendingQuestion: {} as Session["pendingQuestion"],
        }),
        session("runs", { busy: true }),
        session("done"),
        session("quiet"),
      ],
      new Set(["done"]),
      null,
      new Map(),
    );
    expect([...states]).toEqual([
      ["asks", "needs-input"],
      ["runs", "running"],
      ["done", "unread"],
      ["quiet", "idle"],
    ]);
  });

  it("counts unseen replies as unread except for the chat in view", () => {
    const replies = new Map([
      ["shown", 2],
      ["other", 1],
    ]);
    const states = irgatChatStates(
      [session("shown"), session("other")],
      new Set(),
      "shown",
      replies,
    );
    expect(states.get("shown")).toBe("idle");
    expect(states.get("other")).toBe("unread");
  });
});

describe("irgatChatTitles", () => {
  it("lets an open chat's title override the stored one", () => {
    const titles = irgatChatTitles(
      new Map([
        ["a", "Stored A"],
        ["b", "Stored B"],
      ]),
      [session("a", { title: "Live A" })],
    );
    expect(titles.get("a")).toBe("Live A");
    expect(titles.get("b")).toBe("Stored B");
  });
});
