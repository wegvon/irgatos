import { describe, expect, it } from "vitest";
import { type SessionSummary } from "../../features/sessions/data/sessionStore";
import {
  newSession,
  type LinkedWorkItem,
  type Session,
} from "../../features/sessions/model/session";
import {
  inboxRelatedSessionSummaries,
  openProjectSessionSummaries,
  projectRowHint,
} from "./sidebarSessionRows";

const workItem = { provider: "github" } as unknown as LinkedWorkItem;

const summary = (
  id: string,
  updatedAt: number,
  fields: Partial<SessionSummary> = {},
): SessionSummary => ({
  id,
  cwd: "/repo",
  harness: "claude",
  model: "old-model",
  runtimeMode: "supervised",
  title: `stored ${id}`,
  createdAt: updatedAt,
  updatedAt,
  ...fields,
});

const session = (id: string, fields: Partial<Session> = {}): Session => ({
  ...newSession("claude", "/repo"),
  id,
  ...fields,
});

describe("projectRowHint", () => {
  it("labels a project's branch and repo", () => {
    expect(projectRowHint("/work/irgatos", "main")).toEqual({
      branch: "main",
      repo: "irgatos",
    });
  });

  it("leaves out a missing branch and the home folder's repo", () => {
    expect(projectRowHint("~", null)).toEqual({});
    expect(projectRowHint("", undefined)).toEqual({});
  });
});

describe("inboxRelatedSessionSummaries", () => {
  it("keeps linked chats only, newest first, ties by id", () => {
    const rows = inboxRelatedSessionSummaries(
      [summary("b", 5, { linkedWorkItem: workItem })],
      [
        summary("plain", 9),
        summary("a", 5, { linkedWorkItem: workItem }),
        summary("c", 7, { linkedWorkItem: workItem }),
      ],
      [],
    );
    expect(rows.map((row) => row.id)).toEqual(["c", "a", "b"]);
  });

  it("lets an open chat's live fields win over its stored row", () => {
    const stored = summary("s", 3, { linkedWorkItem: workItem, pinned: true });
    const live = session("s", {
      title: "live title",
      model: "new-model",
      linkedWorkItem: workItem,
    });
    const [row] = inboxRelatedSessionSummaries([stored], [], [live]);
    expect(row.model).toBe("new-model");
    expect(row.title).toBe("live title");
    expect(row.pinned).toBe(true);
    expect(row.updatedAt).toBe(3);
  });

  it("skips inbox asks and unlinked open chats", () => {
    const rows = inboxRelatedSessionSummaries(
      [],
      [],
      [
        session("ask", {
          linkedWorkItem: workItem,
          inboxAsk: {} as Session["inboxAsk"],
        }),
        session("unlinked"),
      ],
    );
    expect(rows).toEqual([]);
  });
});

describe("openProjectSessionSummaries", () => {
  it("lists the project's own chats with its labels", () => {
    const rows = openProjectSessionSummaries(
      [
        session("mine"),
        session("other", { cwd: "/elsewhere" }),
        session("ephemeral", { ephemeral: true }),
        session("worker", { orchestrationLeadId: "lead" }),
      ],
      "/repo",
      "main",
    );
    expect(rows.map((row) => row.id)).toEqual(["mine"]);
    expect(rows[0].branch).toBe("main");
    expect(rows[0].repo).toBe("repo");
  });
});
