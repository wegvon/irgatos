import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { newSession } from "../../sessions/model/session";
import { remoteWebSession } from "./remote";

describe("remote chats", () => {
  it("shows a remote chat like a local one, without hidden or draft turns", () => {
    const session = {
      ...newSession("codex", "remote://env-1/home/t/api", "gpt"),
      id: "far",
      title: "Deploy",
      busy: true,
      blocks: [
        { id: "a", role: "user" as const, text: "deploy" },
        { id: "b", role: "user" as const, text: "nudge", internal: true },
        { id: "c", role: "user" as const, text: "later", draft: true },
        { id: "d", role: "assistant" as const, text: "on it" },
      ],
    };
    const web = remoteWebSession(session, "boss · api");
    expect(web).toMatchObject({ id: "far", title: "Deploy", projectLabel: "boss · api", busy: true, omitted: 0, deletable: false });
    expect(web.blocks.map((b) => b.id)).toEqual(["a", "d"]);
  });
});
