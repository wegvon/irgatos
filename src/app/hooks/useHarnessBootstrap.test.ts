import { describe, expect, it, vi } from "vitest";
import {
  newSession,
  type Block,
  type BtwThread,
  type Session,
} from "../../features/sessions/model/session";
import { codexThreadIds } from "./useHarnessBootstrap";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

const thread = (fields: Partial<BtwThread>) =>
  ({ id: crypto.randomUUID(), ...fields }) as BtwThread;
const block = (btwThreads: BtwThread[]) =>
  ({ id: crypto.randomUUID(), role: "user", text: "", btwThreads }) as Block;

describe("codexThreadIds", () => {
  it("collects a Codex session's own thread and its Codex side threads", () => {
    const session: Session = {
      ...newSession("codex", "/repo"),
      providerSessionId: "main",
      blocks: [
        block([
          thread({ providerThreadId: "side" }),
          thread({ harness: "claude", providerThreadId: "claude-side" }),
          thread({}),
        ]),
      ],
    };
    expect([...codexThreadIds(session)]).toEqual(["main", "side"]);
  });

  it("keeps only side threads explicitly answered by Codex elsewhere", () => {
    const session: Session = {
      ...newSession("claude", "/repo"),
      providerSessionId: "claude-main",
      blocks: [
        block([
          thread({ providerThreadId: "inherits-claude" }),
          thread({ harness: "codex", providerThreadId: "codex-side" }),
        ]),
        block([thread({ harness: "codex", providerThreadId: "codex-side" })]),
      ],
    };
    expect([...codexThreadIds(session)]).toEqual(["codex-side"]);
  });
});
