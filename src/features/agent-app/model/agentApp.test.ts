// @vitest-environment happy-dom
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { newSession, type Block } from "../../sessions/model/session";
import {
  resetHarnessModelOverlays,
  setHarnessModels,
} from "../../sessions/model/models";
import {
  loadSessionFolders,
  saveSessionFolders,
} from "../../sessions/model/sessionFolders";
import type { Note } from "../../notes";
import type { Artifact } from "../../artifacts/artifacts";
import type { Worktree } from "../../source-control/model/worktrees";
import { handleAgentApp, notePreview, canAccessAgentAppProject, canReadAgentAppSession, type AgentAppHost } from "./agentApp";
import { createIrgat, irgatKnownProjects, irgatLook, findIrgat, listIrgats, saveIrgatAbilities, saveIrgatSessionId } from "../../irgats/model/irgat";
import { approveProjectAccess, projectAccessBlock } from "../../irgats/model/irgatProjectAccess";
import { rememberProject } from "../../projects/model/recents";

vi.mock("../../../integrations/harness/core/availability", () => ({
  isHarnessAvailable: (id: string) => id === "codex",
}));

const note: Note = {
  id: "n1",
  slug: "plan",
  title: "Plan",
  body: "First paragraph.\n\nSecond paragraph.\n\nThird paragraph should stay out of list.",
  tags: ["work"],
  slugPending: false,
  createdAt: 1,
  updatedAt: 2,
};
const artifact: Artifact = {
  id: "artifact-1",
  kind: "document",
  title: note.title,
  body: note.body,
  createdAt: 1,
  updatedAt: 2,
};
const featureWorktree: Worktree = {
  path: "/tmp/project-worktrees/feature",
  branch: "feature",
  head: "abc123",
  isMain: false,
  locked: false,
  prunable: false,
  missing: false,
  dirty: false,
  unpushed: 0,
  sessionIds: [],
};

const storedValues = new Map<string, string>();
vi.stubGlobal("localStorage", {
  clear: () => storedValues.clear(),
  getItem: (key: string) => storedValues.get(key) ?? null,
  setItem: (key: string, value: string) => storedValues.set(key, value),
  removeItem: (key: string) => storedValues.delete(key),
});

beforeEach(() => {
  localStorage.clear();
  setHarnessModels("codex", [
    {
      id: "codex:test",
      harness: "codex",
      name: "Test model",
      settings: [
        {
          id: "effort",
          label: "Effort",
          kind: "select",
          value: "medium",
          options: [
            { value: "medium", label: "Medium" },
            { value: "high", label: "High" },
          ],
        },
      ],
    },
  ]);
});

afterEach(() => {
  resetHarnessModelOverlays();
});

function fixture() {
  const source = newSession("codex", "/tmp/project", "codex:test");
  source.id = "lead";
  const host: AgentAppHost = {
    start: vi.fn(async () => {}),
    sessions: vi.fn(async () => [
      {
        id: "other",
        title: "Other",
        harness: "codex",
        model: "codex:test",
        busy: false,
        hasDraft: false,
        archived: false,
      },
    ]),
    session: vi.fn(async (id) =>
      id === "other" ? { ...newSession("codex", source.cwd), id } : null,
    ),
    send: vi.fn(async () => ({ alreadySubmitted: false })),
    draft: vi.fn(async () => ({ alreadySaved: false, draft: true })),
    stop: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    worktrees: vi.fn(async () => ({
      worktrees: [
        { ...featureWorktree },
        { ...featureWorktree, path: source.cwd, isMain: true, branch: "main" },
      ],
      defaultRoot: "/tmp/project-worktrees",
    })),
    createWorktree: vi.fn(async () => ({ ...featureWorktree })),
    notes: vi.fn(async () => [note]),
    note: vi.fn(async (id) => (id === note.id ? note : null)),
    saveNote: vi.fn(async (input) => ({ ...note, ...input })),
    isIrgat: () => false,
  };
  return { source, host };
}

describe("agent app commands", () => {
  it("uses the authenticated source chat for window calls, without requiring a project", async () => {
    const { source, host } = fixture();
    host.computer = vi.fn(async () => ({ screenshot_file_path: "/tmp/window.png" }));
    await handleAgentApp(source, "read-1", "computer.read", {}, host);
    expect(host.computer).toHaveBeenCalledWith(source.id, "get_window_state", {});
    await handleAgentApp(source, "act-1", "computer.act", { tool: "type_text", args: { text: "Hello" } }, host);
    expect(host.computer).toHaveBeenCalledWith(source.id, "type_text", { text: "Hello" });
    await handleAgentApp(source, "act-2", "computer.act", { tool: "set_value", args: { element_token: "s0000000b:4", value: "Two" } }, host);
    expect(host.computer).toHaveBeenCalledWith(source.id, "set_value", { element_token: "s0000000b:4", value: "Two" });
    await handleAgentApp(source, "read-2", "computer.read", { query: "Save", since: "latest", tree_format: "both", include_screenshot: false, timeout_ms: 5000 }, host);
    expect(host.computer).toHaveBeenCalledWith(source.id, "get_window_state", { query: "Save", since: "latest", tree_format: "both", include_screenshot: false, timeout_ms: 5000 });
    await expect(handleAgentApp(source, "bad-3", "computer.read", { tree_format: "xml" }, host)).rejects.toThrow("tree_format");
    await expect(handleAgentApp(source, "bad-4", "computer.read", { include_screenshot: "no" }, host)).rejects.toThrow("include_screenshot");
    await expect(handleAgentApp(source, "bad-1", "computer.act", { tool: "kill_app", args: {} }, host)).rejects.toThrow("Unsupported");
    await expect(handleAgentApp(source, "bad-2", "computer.read", { sessionId: "other" }, host)).rejects.toThrow();
    host.isHabitRun = () => true;
    await expect(handleAgentApp(source, "habit-read", "computer.read", {}, host)).rejects.toThrow("Scheduled habits");
    await expect(handleAgentApp(source, "habit-act", "computer.act", { tool: "click", args: {} }, host)).rejects.toThrow("Scheduled habits");
  });
  it.each([undefined, true, false])(
    "uses the Irgat's sidebar preference for both submitted and draft sessions: %s",
    async (showStartedSessionsInSidebar) => {
      const { source, host } = fixture();
      host.isIrgat = () => true;
      host.irgatOf = () => ({
        id: "irgat",
        projects: [source.cwd],
        showStartedSessionsInSidebar,
      });
      for (const draft of [false, true]) {
        await handleAgentApp(source, `launch-${draft}`, "sessions.start", {
          prompt: "Review the project",
          draft,
          notifyOnComplete: false,
        }, host);
        const launch = vi.mocked(host.start).mock.calls.at(-1)![0];
        expect(launch.sidebarHidden).toBe(
          showStartedSessionsInSidebar === false ? true : undefined,
        );
      }
    },
  );

  it("uses the owning Irgat's preference when a habit starts a session", async () => {
    const { source, host } = fixture();
    host.isHabitRun = () => true;
    host.irgatOf = () => ({
      id: "irgat",
      projects: [source.cwd],
      showStartedSessionsInSidebar: false,
    });
    await handleAgentApp(source, "habit-launch", "sessions.start", {
      prompt: "Review the project",
      notifyOnComplete: false,
    }, host);
    expect(host.start).toHaveBeenCalledWith(
      expect.objectContaining({ sidebarHidden: true }),
      "app-lead-habit-launch",
    );
  });

  it("files a Irgat's sessions into a folder named after it", async () => {
    const { source, host } = fixture();
    host.isIrgat = () => true;
    host.irgatOf = () => ({
      id: "irgat",
      projects: [source.cwd],
      showStartedSessionsInSidebar: true,
      folder: { name: "Captain Jack", color: "#5b8def" },
    });
    for (const request of ["first", "second"])
      await handleAgentApp(source, request, "sessions.start", {
        prompt: "Review the project",
        notifyOnComplete: false,
      }, host);
    expect(loadSessionFolders(source.cwd)).toEqual([
      expect.objectContaining({
        name: "Captain Jack",
        customColor: "#5b8def",
        sessionIds: ["app-lead-first", "app-lead-second"],
      }),
    ]);
  });

  it("returns the ID the machine running the session gave it", async () => {
    const { source, host } = fixture();
    vi.mocked(host.start).mockResolvedValueOnce("host-session-1");
    const result = await handleAgentApp(source, "remote", "sessions.start", {
      prompt: "Review the open pull requests",
      notifyOnComplete: false,
    }, host);
    expect(result).toEqual(expect.objectContaining({ id: "host-session-1" }));
  });

  it("leaves a hidden Irgat session out of its folder", async () => {
    const { source, host } = fixture();
    host.isIrgat = () => true;
    host.irgatOf = () => ({
      id: "irgat",
      projects: [source.cwd],
      showStartedSessionsInSidebar: false,
      folder: { name: "Captain Jack", color: "#5b8def" },
    });
    await handleAgentApp(source, "hidden", "sessions.start", {
      prompt: "Review the project",
      notifyOnComplete: false,
    }, host);
    expect(loadSessionFolders(source.cwd)).toEqual([]);
  });

  describe.each([
    ["sessions.stop", "stopped"],
    ["sessions.archive", "archived"],
    ["sessions.delete", "deleted"],
  ] as const)("%s", (action, resultField) => {
    it("manages a running session in the caller's project", async () => {
      const { source, host } = fixture();
      vi.mocked(host.session).mockResolvedValue({
        ...newSession("codex", source.cwd),
        id: "other",
        busy: true,
      });
      expect(
        await handleAgentApp(
          source,
          "manage",
          action,
          { sessionId: "other" },
          host,
        ),
      ).toEqual({ sessionId: "other", [resultField]: true });
      if (action === "sessions.stop") {
        expect(host.stop).toHaveBeenCalledExactlyOnceWith("other");
        expect(host.remove).not.toHaveBeenCalled();
      } else {
        expect(host.remove).toHaveBeenCalledExactlyOnceWith(
          "other",
          action === "sessions.archive" ? "archive" : "delete",
        );
        expect(host.stop).not.toHaveBeenCalled();
      }
    });

    it("lets a Irgat manage sessions in a selected assigned project", async () => {
      const { source, host } = fixture();
      source.cwd = "/home/user";
      host.isIrgat = (id) => id === source.id;
      host.irgatOf = () => ({
        id: "irgat",
        projects: ["/code/app", "/code/site"],
      });
      vi.mocked(host.session).mockResolvedValue({
        ...newSession("codex", "/code/site"),
        id: "other",
      });
      expect(
        await handleAgentApp(
          source,
          "manage",
          action,
          {
            sessionId: "other",
            project: "site",
          },
          host,
        ),
      ).toEqual({ sessionId: "other", [resultField]: true });
      expect(host.sessions).toHaveBeenCalledWith("/code/site");
      await expect(
        handleAgentApp(
          source,
          "outside",
          action,
          {
            sessionId: "other",
            project: "/code/unassigned",
          },
          host,
        ),
      ).rejects.toThrow("Not one of your projects");
      await expect(
        handleAgentApp(
          source,
          "wrong-project",
          action,
          {
            sessionId: "other",
            project: "/code/app",
          },
          host,
        ),
      ).rejects.toThrow("not found in this project");
      expect(
        vi.mocked(host.stop).mock.calls.length +
          vi.mocked(host.remove).mock.calls.length,
      ).toBe(1);
    });

    it("rejects the caller, missing sessions and sessions outside the selected project", async () => {
      const { source, host } = fixture();
      await expect(
        handleAgentApp(source, "self", action, { sessionId: source.id }, host),
      ).rejects.toThrow("calling session");
      await expect(
        handleAgentApp(
          source,
          "missing",
          action,
          { sessionId: "missing" },
          host,
        ),
      ).rejects.toThrow("not found in this project");
      vi.mocked(host.session).mockResolvedValue({
        ...newSession("codex", "/another-project"),
        id: "other",
      });
      await expect(
        handleAgentApp(source, "outside", action, { sessionId: "other" }, host),
      ).rejects.toThrow("not found in this project");
      expect(host.stop).not.toHaveBeenCalled();
      expect(host.remove).not.toHaveBeenCalled();
    });

    it("does not manage Irgat chats, habit runs or orchestration workers", async () => {
      const { source, host } = fixture();
      host.isIrgat = () => true;
      await expect(
        handleAgentApp(source, "irgat", action, { sessionId: "other" }, host),
      ).rejects.toThrow("Only regular project sessions");
      host.isIrgat = () => false;
      host.isHabitRun = () => true;
      await expect(
        handleAgentApp(source, "habit", action, { sessionId: "other" }, host),
      ).rejects.toThrow("Only regular project sessions");
      host.isHabitRun = () => false;
      vi.mocked(host.session).mockResolvedValue({
        ...newSession("codex", source.cwd),
        id: "other",
        orchestrationLeadId: "orchestrator",
      });
      await expect(
        handleAgentApp(source, "worker", action, { sessionId: "other" }, host),
      ).rejects.toThrow("Only regular project sessions");
      expect(host.stop).not.toHaveBeenCalled();
      expect(host.remove).not.toHaveBeenCalled();
    });

    it("rejects invalid request IDs and unsupported fields before making changes", async () => {
      const { source, host } = fixture();
      await expect(
        handleAgentApp(source, "bad/id", action, { sessionId: "other" }, host),
      ).rejects.toThrow("Invalid request ID");
      await expect(
        handleAgentApp(
          source,
          "extra",
          action,
          {
            sessionId: "other",
            deleteWorktree: true,
          },
          host,
        ),
      ).rejects.toThrow("Unknown");
      expect(host.stop).not.toHaveBeenCalled();
      expect(host.remove).not.toHaveBeenCalled();
    });

    it("reports lifecycle failures instead of claiming success", async () => {
      const { source, host } = fixture();
      vi.mocked(host.stop).mockRejectedValue(new Error("operation failed"));
      vi.mocked(host.remove).mockRejectedValue(new Error("operation failed"));
      await expect(
        handleAgentApp(source, "failed", action, { sessionId: "other" }, host),
      ).rejects.toThrow("operation failed");
    });
  });

  it("allows session inspection in a Irgat's projects when its chat lives at home", () => {
    const { source } = fixture();
    source.cwd = "/home/user";
    const projects = ["/code/app", "/code/site"];
    expect(canAccessAgentAppProject(source, "/code/app/", projects)).toBe(true);
    expect(canAccessAgentAppProject(source, "/code/site", projects)).toBe(true);
    expect(canAccessAgentAppProject(source, source.cwd, projects)).toBe(false);
    expect(canAccessAgentAppProject(source, "/code/other", projects)).toBe(
      false,
    );
    expect(canAccessAgentAppProject(source, "/code/app", [])).toBe(false);
    expect(canAccessAgentAppProject(source, source.cwd)).toBe(true);
    expect(canAccessAgentAppProject(source, "/code/app")).toBe(false);
  });

  it.each([undefined, true])("reports completion of Irgat launches with notifyOnComplete=%s", async (notifyOnComplete) => {
    const { source, host } = fixture();
    host.isIrgat = (id) => id === source.id;
    expect(
      await handleAgentApp(
        source,
        "monitored",
        "sessions.start",
        {
          prompt: "Review the API",
          ...(notifyOnComplete === undefined ? {} : { notifyOnComplete }),
        },
        host,
      ),
    ).toMatchObject({
      id: "app-lead-monitored",
      submitted: true,
      notifyOnComplete: true,
    });
    expect(host.start).toHaveBeenLastCalledWith(
      expect.objectContaining({ prompt: "Review the API" }),
      "app-lead-monitored",
      undefined,
      "lead",
    );
    const optedOut = await handleAgentApp(
      source,
      "ordinary",
      "sessions.start",
      { prompt: "Review", notifyOnComplete: false },
      host,
    );
    expect(optedOut).not.toHaveProperty("notifyOnComplete");
    expect(host.start).toHaveBeenLastCalledWith(
      expect.anything(),
      "app-lead-ordinary",
    );
  });

  it("does not monitor a Irgat's unsent draft by default", async () => {
    const { source, host } = fixture();
    host.isIrgat = (id) => id === source.id;
    const result = await handleAgentApp(
      source,
      "draft",
      "sessions.start",
      { prompt: "Review the API", draft: true },
      host,
    );
    expect(result).toMatchObject({ submitted: false, draft: true });
    expect(result).not.toHaveProperty("notifyOnComplete");
    expect(host.start).toHaveBeenCalledWith(
      expect.objectContaining({ draft: true }),
      "app-lead-draft",
    );
  });

  it.each([false, true])("leaves non-Irgat launches unmonitored when habitRun=%s", async (habitRun) => {
    const { source, host } = fixture();
    host.isHabitRun = () => habitRun;
    const result = await handleAgentApp(
      source,
      "ordinary",
      "sessions.start",
      { prompt: "Review the API" },
      host,
    );
    expect(result).not.toHaveProperty("notifyOnComplete");
    expect(host.start).toHaveBeenCalledWith(
      expect.anything(),
      "app-lead-ordinary",
    );
  });

  it("reports completion of a sent follow-up to its calling Irgat", async () => {
    const { source, host } = fixture();
    host.isIrgat = (id) => id === source.id;
    expect(
      await handleAgentApp(
        source,
        "monitored-send",
        "sessions.send",
        {
          sessionId: "other",
          prompt: "Fix the findings",
          notifyOnComplete: true,
        },
        host,
      ),
    ).toMatchObject({ submitted: true, notifyOnComplete: true });
    expect(host.send).toHaveBeenCalledWith(
      "other",
      "Fix the findings",
      "app-lead-monitored-send",
      "lead",
    );
  });

  it.each([
    { reveal: undefined },
    { reveal: true },
    { reveal: true, notifyOnComplete: true },
    { reveal: true, draft: true },
    { reveal: true, placement: "right", besideSessionId: "other" },
  ])("keeps Irgat-launched sessions in the background for %j", async (options) => {
    const { source, host } = fixture();
    host.isIrgat = (id) => id === source.id;
    await handleAgentApp(
      source,
      "background",
      "sessions.start",
      { prompt: "Review the API", ...options },
      host,
    );
    expect(vi.mocked(host.start).mock.calls[0][0]).toMatchObject({
      prompt: "Review the API",
      reveal: false,
    });
  });

  it("reports completion by default through split placement", async () => {
    const { source, host } = fixture();
    host.isIrgat = (id) => id === source.id;
    await handleAgentApp(
      source,
      "monitored-split",
      "sessions.start",
      {
        prompt: "Review",
        placement: "right",
        besideSessionId: "other",
      },
      host,
    );
    expect(host.start).toHaveBeenCalledWith(
      expect.anything(),
      "app-lead-monitored-split",
      {
        direction: "right",
        besideSessionId: "other",
      },
      "lead",
    );
  });

  it.each(["right", "down"])(
    "opens an Irgat's %s split normally when no pane is named",
    async (placement) => {
      const { source, host } = fixture();
      host.isIrgat = (id) => id === source.id;
      await handleAgentApp(
        source,
        "irgat-split",
        "sessions.start",
        { prompt: "Review", placement, reveal: true },
        host,
      );
      expect(host.start).toHaveBeenCalledWith(
        expect.objectContaining({ prompt: "Review", reveal: false }),
        "app-lead-irgat-split",
        undefined,
        "lead",
      );
    },
  );

  it.each(["sessions.start", "sessions.send"])(
    "validates completion notification options for %s before submission",
    async (action) => {
      const { source, host } = fixture();
      const input = {
        prompt: "Review",
        ...(action === "sessions.send" ? { sessionId: "other" } : {}),
      };
      await expect(
        handleAgentApp(
          source,
          "wrong-type",
          action,
          { ...input, notifyOnComplete: "yes" },
          host,
        ),
      ).rejects.toThrow("must be a boolean");
      await expect(
        handleAgentApp(
          source,
          "not-irgat",
          action,
          { ...input, notifyOnComplete: true },
          host,
        ),
      ).rejects.toThrow("only available in a Irgat");
      expect(host.start).not.toHaveBeenCalled();
      expect(host.send).not.toHaveBeenCalled();
      await handleAgentApp(
        source,
        "disabled",
        action,
        { ...input, notifyOnComplete: false },
        host,
      );
    },
  );

  it("rejects completion reports for an unsent draft", async () => {
    const { source, host } = fixture();
    host.isIrgat = () => true;
    await expect(
      handleAgentApp(
        source,
        "draft-notify",
        "sessions.start",
        {
          prompt: "Review",
          draft: true,
          notifyOnComplete: true,
        },
        host,
      ),
    ).rejects.toThrow("unsent draft");
    expect(host.start).not.toHaveBeenCalled();
  });

  it("lets a Irgat page its own chat without requiring a project", async () => {
    const { source, host } = fixture();
    host.isIrgat = (id) => id === source.id;
    host.readConversation = vi.fn(async () => ({ sessionId: source.id, title: "Irgat", busy: false, hasDraft: false, turns: [], nextBefore: "older" }));
    const options = { before: "cursor", limit: 3, maxChars: 1200 };
    expect(await handleAgentApp(source, "own-chat", "sessions.read", { sessionId: source.id, ...options }, host)).toMatchObject({ nextBefore: "older" });
    expect(host.readConversation).toHaveBeenCalledWith(source, options);
    expect(host.sessions).not.toHaveBeenCalled();
  });

  it("lists and reads the same Irgat's main and child chats without granting project access", async () => {
    const { source, host } = fixture();
    source.cwd = "/home";
    source.blocks = [{ id: "main-user", role: "user", text: "Ana sohbet" }];
    const child = { ...newSession("codex", "/home"), id: "child-1", title: "Chat 1",
      blocks: [{ id: "child-user", role: "user" as const, text: "Alt sohbetin son mesajı" }] };
    const foreign = { ...newSession("codex", "/home"), id: "foreign" };
    const ids = [source.id, child.id];
    const owner = { id: "irgat-invader", projects: [] as string[], sessionIds: ids };
    host.irgatOf = (id) => ids.includes(id) ? owner : undefined;
    host.isIrgat = (id) => ids.includes(id) || id === foreign.id;
    host.session = vi.fn(async (id) => [source, child, foreign].find((chat) => chat.id === id) ?? null);
    host.requestProjectAccess = vi.fn();

    for (const caller of [source, child]) {
      const listed = await handleAgentApp(caller, `list-${caller.id}`, "sessions.list", {}, host);
      expect(listed).toMatchObject({ irgatId: owner.id,
        sessions: [{ id: source.id }, { id: child.id, title: "Chat 1" }] });
      const target = caller === source ? child : source;
      const page = await handleAgentApp(caller, `read-${caller.id}`, "sessions.read", { sessionId: target.id }, host);
      expect(page).toMatchObject({ sessionId: target.id,
        turns: [{ user: { text: target.blocks[0].text } }] });
      expect(canReadAgentAppSession(caller, target, owner.projects, ids)).toBe(true);
      expect(canReadAgentAppSession(caller, foreign, owner.projects, ids)).toBe(false);
      await expect(handleAgentApp(caller, `foreign-${caller.id}`, "sessions.read", { sessionId: foreign.id }, host)).rejects.toThrow("Pass \"project\"");
      await expect(handleAgentApp(caller, `private-${caller.id}`, "sessions.list", { project: "/code/private" }, host)).rejects.toThrow("Not one of your projects");
    }
    expect(host.sessions).not.toHaveBeenCalled();
    expect(host.requestProjectAccess).not.toHaveBeenCalled();
  });

  it("reads a listed project session in bounded pages", async () => {
    const { source, host } = fixture();
    const result = await handleAgentApp(
      source,
      "read-1",
      "sessions.read",
      { sessionId: "other" },
      host,
    );
    expect(result).toMatchObject({ sessionId: "other", turns: [] });
    await expect(
      handleAgentApp(
        source,
        "read-2",
        "sessions.read",
        { sessionId: "missing" },
        host,
      ),
    ).rejects.toThrow("not found in this project");
  });

  it("sends a follow-up only to a listed idle session", async () => {
    const { source, host } = fixture();
    expect(
      await handleAgentApp(
        source,
        "send-1",
        "sessions.send",
        { sessionId: "other", prompt: "Continue the review" },
        host,
      ),
    ).toMatchObject({ sessionId: "other", submitted: true });
    expect(host.send).toHaveBeenCalledWith(
      "other",
      "Continue the review",
      "app-lead-send-1",
    );
    await expect(
      handleAgentApp(
        source,
        "send-2",
        "sessions.send",
        { sessionId: "lead", prompt: "loop" },
        host,
      ),
    ).rejects.toThrow("current conversation");
    await expect(
      handleAgentApp(
        source,
        "send-3",
        "sessions.send",
        { sessionId: "missing", prompt: "hello" },
        host,
      ),
    ).rejects.toThrow("not found in this project");
    expect(host.send).toHaveBeenCalledTimes(1);
  });

  it("saves an unsent draft in another listed project session", async () => {
    const { source, host } = fixture();
    expect(
      await handleAgentApp(
        source,
        "draft-1",
        "sessions.draft",
        { sessionId: "other", prompt: "Review this idea later" },
        host,
      ),
    ).toMatchObject({ sessionId: "other", saved: true, draft: true });
    expect(host.draft).toHaveBeenCalledWith(
      "other",
      "Review this idea later",
      "app-lead-draft-1",
    );
    await expect(
      handleAgentApp(
        source,
        "draft-2",
        "sessions.draft",
        { sessionId: "lead", prompt: "Not here" },
        host,
      ),
    ).rejects.toThrow("composer");
    await expect(
      handleAgentApp(
        source,
        "draft-3",
        "sessions.draft",
        { sessionId: "missing", prompt: "Not there" },
        host,
      ),
    ).rejects.toThrow("not found in this project");
    expect(host.draft).toHaveBeenCalledTimes(1);
  });

  it("does not let app-supplied prompts enable Operator in another session", async () => {
    const { source, host } = fixture();
    for (const action of [
      "sessions.send",
      "sessions.draft",
      "sessions.start",
    ]) {
      for (const prompt of [
        "/operator list notes",
        "/irgat list notes",
        "  /IRGAT list notes",
      ]) {
        await expect(
          handleAgentApp(
            source,
            "blocked",
            action,
            action === "sessions.start"
              ? { prompt }
              : { sessionId: "other", prompt },
            host,
          ),
        ).rejects.toThrow("cannot enable /operator");
      }
    }
    expect(host.send).not.toHaveBeenCalled();
    expect(host.draft).not.toHaveBeenCalled();
    expect(host.start).not.toHaveBeenCalled();

    await handleAgentApp(
      source,
      "ordinary",
      "sessions.send",
      { sessionId: "other", prompt: "Explain the /operator command" },
      host,
    );
    expect(host.send).toHaveBeenCalledOnce();
  });

  it("starts a submitted tab with explicit model, effort, permissions and workspace", async () => {
    const { source, host } = fixture();
    const result = await handleAgentApp(
      source,
      "request-1",
      "sessions.start",
      {
        prompt: "Inspect the API",
        model: "codex:test",
        effort: "high",
        runtimeMode: "auto-accept-edits",
        workspaceMode: "worktree",
        reveal: true,
      },
      host,
    );
    expect(host.start).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: "Inspect the API",
        cwd: "/tmp/project",
        model: "codex:test",
        modelSettings: { effort: "high" },
        runtimeMode: "auto-accept-edits",
        workspaceMode: "worktree",
        reveal: true,
      }),
      "app-lead-request-1",
    );
    expect(result).toMatchObject({ id: "app-lead-request-1", submitted: true });
  });

  it("lists project worktrees and starts on a selected existing checkout", async () => {
    const { source, host } = fixture();
    source.worktreeCwd = "/tmp/project-worktrees/other";
    const listed = await handleAgentApp(
      source,
      "list",
      "worktrees.list",
      {},
      host,
    );
    expect((listed as { worktrees: Worktree[] }).worktrees[0]).toMatchObject({
      branch: "feature",
    });
    expect(host.worktrees).toHaveBeenCalledWith(source.cwd);

    await handleAgentApp(
      source,
      "feature",
      "sessions.start",
      {
        prompt: "Review feature",
        worktreeCwd: featureWorktree.path,
      },
      host,
    );
    expect(host.start).toHaveBeenCalledWith(
      expect.objectContaining({ worktreeCwd: featureWorktree.path }),
      "app-lead-feature",
    );
    await handleAgentApp(
      source,
      "main",
      "sessions.start",
      {
        prompt: "Review main",
        worktreeCwd: source.cwd,
      },
      host,
    );
    expect(host.start).toHaveBeenLastCalledWith(
      expect.objectContaining({ worktreeCwd: undefined }),
      "app-lead-main",
    );
  });

  it("rejects unavailable or conflicting worktree choices before launching", async () => {
    const { source, host } = fixture();
    for (const input of [
      { prompt: "A", worktreeCwd: "/tmp/other-repo" },
      {
        prompt: "A",
        workspaceMode: "worktree",
        worktreeCwd: featureWorktree.path,
      },
      { prompt: "A", worktreeBase: "main", worktreeCwd: featureWorktree.path },
    ]) {
      await expect(
        handleAgentApp(source, "invalid", "sessions.start", input, host),
      ).rejects.toThrow();
    }
    vi.mocked(host.worktrees).mockResolvedValueOnce({
      worktrees: [{ ...featureWorktree, missing: true }],
      defaultRoot: "/tmp/project-worktrees",
    });
    await expect(
      handleAgentApp(
        source,
        "missing",
        "sessions.start",
        { prompt: "A", worktreeCwd: featureWorktree.path },
        host,
      ),
    ).rejects.toThrow("unavailable in this project");
    expect(host.start).not.toHaveBeenCalled();
  });

  it.each([
    ["/tmp/project", "/tmp/project-worktrees/source"],
    ["/tmp/other", undefined],
  ])("inherits a worktree only when launching in the source project: %s", async (project, expectedWorktree) => {
    const { source, host } = fixture();
    source.worktreeCwd = "/tmp/project-worktrees/source";
    host.isIrgat = () => true;
    host.irgatOf = () => ({ id: "irgat", projects: [source.cwd, "/tmp/other"] });
    await handleAgentApp(source, "launch", "sessions.start", {
      prompt: "Review the project",
      project,
      notifyOnComplete: false,
    }, host);
    const launch = vi.mocked(host.start).mock.calls[0][0];
    expect(launch.cwd).toBe(project);
    expect(launch.worktreeCwd).toBe(expectedWorktree);
  });

  it("only requests access from Irgat chats and rejects ambiguous or unregistered names", async () => {
    const { source, host } = fixture();
    const request = vi.fn();
    host.requestProjectAccess = request;
    await expect(handleAgentApp(source, "ordinary", "projects.requestAccess", { project: "app" }, host))
      .rejects.toThrow("only available in a Irgat chat");
    host.isIrgat = () => true;
    host.irgatOf = () => ({ id: "irgat", projects: [] });
    host.projects = () => [{ name: "app", path: "/code/app" }, { name: "app", path: "/other/app" }];
    await expect(handleAgentApp(source, "ambiguous", "projects.requestAccess", { project: "app" }, host))
      .rejects.toThrow("registered project path");
    await expect(handleAgentApp(source, "unregistered", "projects.requestAccess", { project: "/code/private" }, host))
      .rejects.toThrow("registered project path");
    await expect(handleAgentApp(source, "forged", "projects.requestAccess", { project: "/code/app", approved: true }, host))
      .rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    expect(host.start).not.toHaveBeenCalled();
    expect(await handleAgentApp(source, "valid", "projects.requestAccess", { project: "/code/app" }, host))
      .toMatchObject({ pending: true, access: false });
    expect(request).toHaveBeenCalledWith(source.id, "irgat", "/code/app");
  });

  it("lets a Irgat message another Irgat without project access", async () => {
    const { source, host } = fixture();
    const messageIrgat = vi.fn(async () => ({ alreadySubmitted: false }));
    host.irgats = () => [
      { id: "invader", name: "IrgatInvader", busy: false },
      { id: "local", name: "LocalAI", busy: false },
    ];
    host.messageIrgat = messageIrgat;
    await expect(handleAgentApp(source, "plain", "irgats.list", {}, host))
      .rejects.toThrow("Only a Irgat's chat");
    host.isIrgat = (id) => id === source.id;
    host.irgatOf = () => ({ id: "invader", projects: [] });
    expect(await handleAgentApp(source, "list", "irgats.list", {}, host)).toEqual({
      irgats: [{ id: "local", name: "LocalAI", busy: false }],
    });
    await expect(handleAgentApp(source, "self", "irgats.send", {
      irgat: "irgatinvader", message: "Hi",
    }, host)).rejects.toThrow("yourself");
    await expect(handleAgentApp(source, "extra", "irgats.send", {
      irgat: "LocalAI", message: "Hi", project: "localai",
    }, host)).rejects.toThrow("Unknown irgats.send fields");
    expect(await handleAgentApp(source, "ask", "irgats.send", {
      irgat: "localai", message: "What is rem's LAN IP?",
    }, host)).toMatchObject({
      irgatId: "local", name: "LocalAI", submitted: true, notifyOnComplete: true,
    });
    expect(messageIrgat).toHaveBeenCalledWith(
      "local", "What is rem's LAN IP?", `app-${source.id}-ask`, source.id,
    );
  });

  it("hands a job to another Irgat in a thread of its own, and shows what each handles", async () => {
    const { source, host } = fixture();
    const messageIrgat = vi.fn(async () => ({
      alreadySubmitted: false, sessionId: "thread-1", thread: "Fix DNS",
    }));
    host.irgats = () => [
      { id: "chief", name: "Asistan", busy: false },
      { id: "ops", name: "Ops", busy: true, mainBusy: false, threads: ["Coolify (working)"] },
    ];
    host.messageIrgat = messageIrgat;
    host.isIrgat = (id) => id === source.id;
    host.irgatOf = () => ({ id: "chief", projects: [] });
    expect(await handleAgentApp(source, "list", "irgats.list", {}, host)).toEqual({
      irgats: [{ id: "ops", name: "Ops", busy: true, threads: ["Coolify (working)"] }],
    });
    const result = await handleAgentApp(source, "job", "irgats.send", {
      irgat: "Ops", message: "Point the domain at the new server", topic: "  Fix DNS ", newThread: true,
    }, host);
    expect(messageIrgat).toHaveBeenCalledWith(
      "ops", "Point the domain at the new server", `app-${source.id}-job`, source.id,
      { topic: "Fix DNS", newThread: true },
    );
    expect(result).toMatchObject({ submitted: true, sessionId: "thread-1", thread: "Fix DNS" });
    expect((result as { note: string }).note).toContain("“Fix DNS”");
    await expect(handleAgentApp(source, "bad", "irgats.send", {
      irgat: "Ops", message: "Hi", newThread: "yes",
    }, host)).rejects.toThrow("newThread");
  });

  it("lists each Irgat's abilities and projects, and lets a Irgat set its own", async () => {
    const { source, host } = fixture();
    const me = createIrgat();
    const other = createIrgat(["/code/site"]);
    saveIrgatAbilities(other.id, ["publish the website", "  fix broken links "]);
    host.irgats = () => [
      { id: me.id, name: "Me", busy: false },
      { id: other.id, name: "Webmaster", busy: true },
    ];
    host.messageIrgat = vi.fn(async () => ({ alreadySubmitted: false }));
    host.isIrgat = (id) => id === source.id;
    host.irgatOf = () => ({ id: me.id, projects: [] });
    expect(await handleAgentApp(source, "list", "irgats.list", {}, host)).toEqual({
      irgats: [
        {
          id: other.id,
          name: "Webmaster",
          busy: true,
          abilities: ["publish the website", "fix broken links"],
          projects: ["site"],
        },
      ],
    });
    await expect(handleAgentApp(source, "bad", "irgats.abilities", { abilities: "mail" }, host))
      .rejects.toThrow("list of short phrases");
    expect(await handleAgentApp(source, "set", "irgats.abilities", {
      abilities: ["summarize mail", "Summarize mail", "", "- plan the week"],
    }, host)).toMatchObject({ abilities: ["summarize mail", "plan the week"] });
    expect(findIrgat(me.id)?.abilities).toEqual(["summarize mail", "plan the week"]);
    expect(await handleAgentApp(source, "clear", "irgats.abilities", { abilities: [] }, host))
      .toMatchObject({ abilities: [] });
    expect(findIrgat(me.id)?.abilities).toBeUndefined();
  });

  it("only asks the user to create a proposed Irgat", async () => {
    const { source, host } = fixture();
    const propose = vi.fn();
    host.irgats = () => [{ id: "local", name: "LocalAI", busy: false }];
    host.projects = () => [{ path: "/code/books", name: "books" }];
    host.isIrgat = (id) => id === source.id;
    host.irgatOf = () => ({ id: "asistan", projects: [] });
    await expect(handleAgentApp(source, "none", "irgats.propose", {
      name: "Accountant", abilities: ["check invoices"], instructions: "You keep the books.",
    }, host)).rejects.toThrow("Only a Irgat's chat can propose");
    host.proposeIrgat = propose;
    await expect(handleAgentApp(source, "taken", "irgats.propose", {
      name: "localai", abilities: ["x"], instructions: "y",
    }, host)).rejects.toThrow("already exists");
    await expect(handleAgentApp(source, "noAbilities", "irgats.propose", {
      name: "Accountant", abilities: [], instructions: "y",
    }, host)).rejects.toThrow("at least one ability");
    await expect(handleAgentApp(source, "badProject", "irgats.propose", {
      name: "Accountant", abilities: ["x"], instructions: "y", projects: ["/code/private"],
    }, host)).rejects.toThrow("not a registered project");
    expect(await handleAgentApp(source, "ok", "irgats.propose", {
      name: "Accountant", abilities: ["check invoices"], instructions: "You keep the books.",
      projects: ["books"],
    }, host)).toMatchObject({ name: "Accountant", pending: true });
    expect(propose).toHaveBeenCalledWith(source.id, "asistan", {
      name: "Accountant",
      abilities: ["check invoices"],
      instructions: "You keep the books.",
      projects: ["/code/books"],
    });
    expect(listIrgats().some((irgat) => irgat.name === "Accountant")).toBe(false);
  });

  it("stops Irgats that keep messaging agents without the user", async () => {
    const { source, host } = fixture();
    const messageIrgat = vi.fn(async () => ({ alreadySubmitted: false }));
    host.irgats = () => [{ id: "local", name: "LocalAI", busy: false }];
    host.messageIrgat = messageIrgat;
    host.isIrgat = (id) => id === source.id;
    host.irgatOf = () => ({ id: "invader", projects: [] });
    const block = (id: string, extra: Partial<Block>): Block => ({ id, role: "user", text: id, ...extra });
    source.blocks = [
      block("user", {}),
      ...Array.from({ length: 6 }, (_, index) =>
        index % 2
          ? block(`in-${index}`, { fromIrgat: { id: "local", name: "LocalAI" } })
          : block(`reply-${index}`, {
              internal: true,
              irgatSessionCompletion: { sessionId: "s", title: "LocalAI", status: "completed", agentReply: true },
            })),
    ];
    await expect(handleAgentApp(source, "again", "irgats.send", {
      irgat: "LocalAI", message: "And?",
    }, host)).rejects.toThrow("since the user last wrote");
    expect(messageIrgat).not.toHaveBeenCalled();
    source.blocks.push(block("user-again", {}));
    expect(await handleAgentApp(source, "fresh", "irgats.send", {
      irgat: "LocalAI", message: "And?",
    }, host)).toMatchObject({ submitted: true });
  });

  it("lets a Irgat message an idle Claude Code session outside Irgatos", async () => {
    const { source, host } = fixture();
    const outside = [
      { sessionId: "s-api", pid: 10, cwd: "/w/api", name: "api", status: "idle", canMessage: true },
      { sessionId: "s-web", pid: 11, cwd: "/w/web", name: null, status: "busy", canMessage: true },
      { sessionId: "s-old", pid: 12, cwd: "/w/old", status: "idle", canMessage: false },
      { sessionId: "s-ask", pid: 13, cwd: "/w/ask", status: "waiting", canMessage: true },
    ];
    const messageExternalClaude = vi.fn(async () => {});
    host.externalClaudeSessions = async () => outside;
    host.messageExternalClaude = messageExternalClaude;
    await expect(handleAgentApp(source, "plain", "claude.list", {}, host))
      .rejects.toThrow("Only a Irgat's chat");
    host.isIrgat = (id) => id === source.id;
    expect(await handleAgentApp(source, "list", "claude.list", {}, host)).toEqual({
      sessions: [
        { id: "s-api", name: "api", folder: "/w/api", busy: false, canMessage: true },
        { id: "s-web", name: "web", folder: "/w/web", busy: true, canMessage: true },
        { id: "s-old", name: "old", folder: "/w/old", busy: false, canMessage: false },
        { id: "s-ask", name: "ask", folder: "/w/ask", busy: true, canMessage: true },
      ],
    });
    await expect(handleAgentApp(source, "busy", "claude.send", { session: "web", message: "Hi" }, host))
      .rejects.toThrow("busy");
    await expect(handleAgentApp(source, "prompt", "claude.send", { session: "ask", message: "Hi" }, host))
      .rejects.toThrow("busy");
    await expect(handleAgentApp(source, "old", "claude.send", { session: "old", message: "Hi" }, host))
      .rejects.toThrow("does not take messages");
    await expect(handleAgentApp(source, "none", "claude.send", { session: "nope", message: "Hi" }, host))
      .rejects.toThrow("claude.list");
    expect(await handleAgentApp(source, "ask", "claude.send", {
      session: "API", message: "Did the token format change?",
    }, host)).toMatchObject({ sessionId: "s-api", name: "api", submitted: true, notifyOnComplete: true });
    expect(messageExternalClaude).toHaveBeenCalledWith(
      outside[0], "Did the token format change?", `app-${source.id}-ask`, source.id,
    );
  });

  it("requires user approval once before starting four sessions in a sidebar project", async () => {
    const { source, host } = fixture();
    source.cwd = "/home/user";
    const irgat = createIrgat();
    saveIrgatSessionId(irgat.id, source.id);
    rememberProject("/code/repguard");
    host.isIrgat = (id) => id === source.id;
    host.irgatOf = () => findIrgat(irgat.id);
    host.projects = () => irgatLook({ ...irgat, projects: irgatKnownProjects(irgat, "~") }).projects;
    host.requestProjectAccess = vi.fn((sessionId, irgatId, project) => {
      const block = projectAccessBlock(source, irgatId, project);
      if (!source.blocks.some((item) => item.id === block.id)) source.blocks.push(block);
    });
    expect(await handleAgentApp(source, "discover", "projects.list", {}, host)).toEqual([
      { name: "repguard", path: "/code/repguard", access: false },
    ]);
    await expect(handleAgentApp(source, "early", "sessions.start", {
      project: "repguard", prompt: "Weather",
    }, host)).rejects.toThrow("projects.requestAccess");
    expect(host.start).not.toHaveBeenCalled();
    expect(await handleAgentApp(source, "ask", "projects.requestAccess", { project: "Repguard" }, host))
      .toMatchObject({ pending: true, access: false });
    await handleAgentApp(source, "retry", "projects.requestAccess", { project: "/code/repguard" }, host);
    expect(source.blocks.filter((block) => block.irgatProjectAccess)).toHaveLength(1);
    expect(findIrgat(irgat.id)?.projects).toEqual([]);
    expect(canAccessAgentAppProject(source, "/code/repguard", findIrgat(irgat.id)?.projects)).toBe(false);
    const approval = source.blocks.find((block) => block.irgatProjectAccess)!;
    expect(approveProjectAccess(source, approval)).toBe(true);
    expect(findIrgat(irgat.id)?.projects).toEqual(["/code/repguard"]);
    expect(canAccessAgentAppProject(source, "/code/repguard", findIrgat(irgat.id)?.projects)).toBe(true);
    expect(await handleAgentApp(source, "ask-again", "projects.requestAccess", { project: "repguard" }, host))
      .toEqual({ project: "/code/repguard", access: true });
    expect(host.requestProjectAccess).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 4; i++) {
      await handleAgentApp(source, `launch-${i}`, "sessions.start", {
        project: "repguard", prompt: `Weather agent ${i + 1}`,
      }, host);
    }
    expect(host.start).toHaveBeenCalledTimes(4);
    expect(new Set(vi.mocked(host.start).mock.calls.map((call) => call[1])).size).toBe(4);
    for (const [launch] of vi.mocked(host.start).mock.calls) expect(launch.cwd).toBe("/code/repguard");
    await expect(handleAgentApp(source, "outside", "projects.requestAccess", {
      project: "/code/unregistered",
    }, host)).rejects.toThrow("registered project");
    await expect(handleAgentApp(source, "outside-launch", "sessions.start", {
      project: "/code/unregistered", prompt: "Outside",
    }, host)).rejects.toThrow("Not one of your projects");
    expect(host.start).toHaveBeenCalledTimes(4);
  });

  it("validates an explicit worktree in the Irgat's selected project", async () => {
    const { source, host } = fixture();
    source.worktreeCwd = "/tmp/project-worktrees/source";
    host.isIrgat = () => true;
    host.irgatOf = () => ({ id: "irgat", projects: [source.cwd, "/tmp/other"] });
    const chosen = "/tmp/other-worktrees/feature";
    vi.mocked(host.worktrees).mockResolvedValue({
      worktrees: [{ ...featureWorktree, path: chosen }],
      defaultRoot: "/tmp/other-worktrees",
    });
    await handleAgentApp(source, "launch", "sessions.start", {
      prompt: "Review the feature",
      project: "/tmp/other",
      worktreeCwd: chosen,
      notifyOnComplete: false,
    }, host);
    expect(host.worktrees).toHaveBeenCalledWith("/tmp/other");
    expect(host.start).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: "/tmp/other", worktreeCwd: chosen }),
      "app-lead-launch",
    );
  });

  it("creates a worktree on a named new or existing branch", async () => {
    const { source, host } = fixture();
    expect(
      await handleAgentApp(
        source,
        "new",
        "worktrees.create",
        {
          branch: "feature",
          base: "origin/main",
        },
        host,
      ),
    ).toMatchObject({ path: featureWorktree.path });
    expect(host.createWorktree).toHaveBeenCalledWith(
      source.cwd,
      "feature",
      "origin/main",
      false,
    );
    await handleAgentApp(
      source,
      "existing",
      "worktrees.create",
      {
        branch: "feature",
        existing: true,
      },
      host,
    );
    expect(host.createWorktree).toHaveBeenLastCalledWith(
      source.cwd,
      "feature",
      "HEAD",
      true,
    );
    await expect(
      handleAgentApp(
        source,
        "bad",
        "worktrees.create",
        {
          branch: "feature",
          base: "main",
          existing: true,
        },
        host,
      ),
    ).rejects.toThrow("base cannot be set");
    expect(host.createWorktree).toHaveBeenCalledTimes(2);
  });

  it("starts a pane beside the caller or another session in either direction", async () => {
    const { source, host } = fixture();
    await handleAgentApp(
      source,
      "right",
      "sessions.start",
      { prompt: "Inspect the API", placement: "right", draft: true },
      host,
    );
    expect(host.start).toHaveBeenLastCalledWith(
      expect.objectContaining({ draft: true }),
      "app-lead-right",
      { direction: "right", besideSessionId: "lead" },
    );
    await handleAgentApp(
      source,
      "down",
      "sessions.start",
      {
        prompt: "Review the UI",
        placement: "down",
        besideSessionId: "app-lead-right",
      },
      host,
    );
    expect(host.start).toHaveBeenLastCalledWith(
      expect.anything(),
      "app-lead-down",
      { direction: "down", besideSessionId: "app-lead-right" },
    );
  });

  it("rejects invalid pane placement before starting", async () => {
    const { source, host } = fixture();
    for (const input of [
      { prompt: "A", placement: "left" },
      { prompt: "A", besideSessionId: "other" },
      { prompt: "A", placement: "down", besideSessionId: 42 },
    ]) {
      await expect(
        handleAgentApp(source, "invalid", "sessions.start", input, host),
      ).rejects.toThrow();
    }
    expect(host.start).not.toHaveBeenCalled();
  });

  it("inherits the caller's permission mode unless start overrides it", async () => {
    const { source, host } = fixture();
    source.runtimeMode = "auto";
    await handleAgentApp(
      source,
      "inherited-mode",
      "sessions.start",
      { prompt: "Review this" },
      host,
    );
    expect(host.start).toHaveBeenLastCalledWith(
      expect.objectContaining({ runtimeMode: "auto" }),
      "app-lead-inherited-mode",
    );
    await handleAgentApp(
      source,
      "explicit-mode",
      "sessions.start",
      { prompt: "Review this", runtimeMode: "full-access" },
      host,
    );
    expect(host.start).toHaveBeenLastCalledWith(
      expect.objectContaining({ runtimeMode: "full-access" }),
      "app-lead-explicit-mode",
    );
  });

  it("starts with an unsent draft and can immediately move the new session into a folder", async () => {
    const { source, host } = fixture();
    const result = (await handleAgentApp(
      source,
      "draft-launch",
      "sessions.start",
      {
        prompt: "Test prompt",
        model: "codex:test",
        draft: true,
      },
      host,
    )) as { id: string; submitted: boolean; draft: boolean };
    expect(result).toMatchObject({
      id: "app-lead-draft-launch",
      submitted: false,
      draft: true,
    });
    expect(host.start).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: "Test prompt", draft: true }),
      result.id,
    );
    host.sessions = vi.fn(async () => [
      {
        id: result.id,
        title: "Test prompt",
        harness: "codex",
        model: "codex:test",
        busy: false,
        hasDraft: true,
      },
    ]);
    const moved = await handleAgentApp(
      source,
      "folder",
      "folders.move",
      { sessionId: result.id, newFolderName: "test" },
      host,
    );
    expect(moved).toMatchObject({ sessionId: result.id, folderName: "test" });
  });

  it("rejects invalid model settings before starting a session", async () => {
    const { source, host } = fixture();
    await expect(
      handleAgentApp(
        source,
        "bad",
        "sessions.start",
        {
          prompt: "Hello",
          effort: "ultra",
        },
        host,
      ),
    ).rejects.toThrow("Invalid model setting effort");
    expect(host.start).not.toHaveBeenCalled();
    await expect(
      handleAgentApp(
        source,
        "bad-draft",
        "sessions.start",
        { prompt: "Hello", draft: "true" },
        host,
      ),
    ).rejects.toThrow("draft must be a boolean");
    await expect(
      handleAgentApp(source, "unexpected", "toString", {}, host),
    ).rejects.toThrow("Unknown app action");
  });

  it("moves an existing project session into a sidebar folder", async () => {
    const { source, host } = fixture();
    saveSessionFolders(source.cwd, [
      {
        id: "folder-1",
        name: "Research",
        sessionIds: ["lead"],
        collapsed: false,
      },
    ]);
    expect(
      await handleAgentApp(
        source,
        "move",
        "folders.move",
        {
          sessionId: "other",
          folderId: "folder-1",
        },
        host,
      ),
    ).toMatchObject({ folderId: "folder-1", sessionId: "other" });
    expect(loadSessionFolders(source.cwd)[0]?.sessionIds).toEqual([
      "lead",
      "other",
    ]);
  });

  it("creates a folder during a move and rejects unknown sessions", async () => {
    const { source, host } = fixture();
    await expect(
      handleAgentApp(
        source,
        "bad-move",
        "folders.move",
        {
          sessionId: "missing",
          newFolderName: "Research",
        },
        host,
      ),
    ).rejects.toThrow("Session was not found");
    const moved = (await handleAgentApp(
      source,
      "new-folder",
      "folders.move",
      {
        sessionId: "other",
        newFolderName: "Research",
      },
      host,
    )) as { folderId: string; folderName: string };
    expect(moved.folderName).toBe("Research");
    expect(loadSessionFolders(source.cwd)[0]).toMatchObject({
      id: moved.folderId,
      sessionIds: ["other"],
    });
  });

  it("reads the session's own project board through kanban.list", async () => {
    const { source, host } = fixture();
    const load = vi.fn(async (project: string) => ({
      id: "b1",
      project,
      columns: [{ id: "c1", title: "Backlog", cards: [], createdAt: 0, updatedAt: 0 }],
      createdAt: 0,
    }));
    host.kanban = {
      load,
      create: vi.fn(),
      update: vi.fn(),
      move: vi.fn(),
      link: vi.fn(),
    };
    const listed = (await handleAgentApp(source, "board", "kanban.list", {}, host)) as {
      boards: { project: string; columns: { title: string }[] }[];
    };
    expect(load).toHaveBeenCalledWith(source.cwd);
    expect(listed.boards[0].columns[0].title).toBe("Backlog");
    await expect(
      handleAgentApp(source, "bad", "kanban.list", { column: "x" }, host),
    ).rejects.toThrow();
  });

  it("lists short note previews and reads one full note on request", async () => {
    const { source, host } = fixture();
    const listed = (await handleAgentApp(
      source,
      "list",
      "notes.list",
      {},
      host,
    )) as {
      notes: Array<{ preview: string; body?: string }>;
    };
    expect(listed.notes[0]?.preview).toBe(
      "First paragraph.\n\nSecond paragraph.",
    );
    expect(listed.notes[0]).not.toHaveProperty("body");
    expect(notePreview("A".repeat(500))).toHaveLength(400);
    expect(
      await handleAgentApp(source, "read", "notes.read", { id: "n1" }, host),
    ).toMatchObject({ body: note.body });
  });

  it("creates a note with source metadata and reuses the same request ID safely", async () => {
    const { source, host } = fixture();
    let created: Note | null = null;
    host.note = vi.fn(async (id) => (id === created?.id ? created : null));
    host.saveNote = vi.fn(async (input) => {
      created = { ...note, ...input };
      return created;
    });
    const input = { body: "# Work plan\n\nNext steps", tags: ["#Work"] };
    const saved = await handleAgentApp(
      source,
      "create-1",
      "notes.write",
      input,
      host,
    );
    expect(saved).toMatchObject({
      id: "app-lead-create-1",
      title: "Work plan",
      body: input.body,
      tags: ["work"],
      sourceSessionId: source.id,
      sourceCwd: source.cwd,
    });
    expect(
      await handleAgentApp(source, "create-1", "notes.write", input, host),
    ).toEqual(saved);
    expect(host.saveNote).toHaveBeenCalledTimes(1);
    await expect(
      handleAgentApp(
        source,
        "create-1",
        "notes.write",
        {
          body: "Different body",
        },
        host,
      ),
    ).rejects.toThrow("Request ID was already used");
  });

  it("saves artifacts separately, returns metadata, and attaches one reference on retries", async () => {
    const { source, host } = fixture();
    host.isIrgat = () => true;
    let created: Artifact | null = null;
    host.artifact = vi.fn(async (id) => (id === created?.id ? created : null));
    host.saveArtifact = vi.fn(async (input) => {
      created = { ...artifact, ...input };
      return created;
    });
    host.postArtifact = vi.fn();
    const input = {
      kind: "document",
      title: "PR review",
      body: "# PR review\n\nFull report",
      summary: "Merge queue and blockers",
    };
    const result = await handleAgentApp(
      source,
      "report-1",
      "artifacts.write",
      input,
      host,
    );
    expect(result).toEqual({
      id: "artifact-lead-report-1",
      kind: "document",
      title: input.title,
      summary: input.summary,
      saved: true,
      attached: true,
    });
    expect(result).not.toHaveProperty("body");
    expect(host.saveNote).not.toHaveBeenCalled();
    expect(host.saveArtifact).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceSessionId: source.id,
        body: input.body,
        kind: "document",
      }),
    );
    expect(
      await handleAgentApp(source, "report-1", "artifacts.write", input, host),
    ).toEqual(result);
    expect(host.saveArtifact).toHaveBeenCalledTimes(1);
    await expect(
      handleAgentApp(
        source,
        "report-1",
        "artifacts.write",
        { ...input, body: "Different" },
        host,
      ),
    ).rejects.toThrow("Request ID was already used");
    expect(host.postArtifact).toHaveBeenCalledWith(source.id, {
      id: "artifact-lead-report-1",
      kind: "document",
      title: input.title,
      summary: input.summary,
    });
  });

  it("revises a document without changing omitted fields and refuses note IDs", async () => {
    const { source, host } = fixture();
    host.isIrgat = () => true;
    host.artifact = vi.fn(async (id) =>
      id === "artifact-1" ? { ...artifact, id } : null,
    );
    host.saveArtifact = vi.fn(async (input) => ({ ...artifact, ...input }));
    host.postArtifact = vi.fn();
    await handleAgentApp(
      source,
      "edit",
      "artifacts.write",
      { id: "artifact-1", body: "Revised" },
      host,
    );
    expect(host.saveArtifact).toHaveBeenCalledWith({
      id: "artifact-1",
      title: note.title,
      body: "Revised",
      kind: "document",
    });
    await expect(
      handleAgentApp(
        source,
        "bad",
        "artifacts.write",
        { id: note.id, body: "Oops" },
        host,
      ),
    ).rejects.toThrow("Artifact was not found");
    expect(host.saveNote).not.toHaveBeenCalled();
  });

  it("allows habit artifacts and recovers an attachment failure without saving twice", async () => {
    const { source, host } = fixture();
    host.isHabitRun = () => true;
    let created: Artifact | null = null;
    host.artifact = vi.fn(async () => created);
    host.saveArtifact = vi.fn(async (input) => {
      created = { ...artifact, ...input };
      return created;
    });
    host.postArtifact = vi
      .fn()
      .mockRejectedValueOnce(new Error("Attachment failed"))
      .mockResolvedValue(undefined);
    const input = { body: "# Habit report\n\nDetails" };
    await expect(
      handleAgentApp(source, "report", "artifacts.write", input, host),
    ).rejects.toThrow("Attachment failed");
    await expect(
      handleAgentApp(source, "report", "artifacts.write", input, host),
    ).resolves.toMatchObject({ attached: true });
    expect(host.saveArtifact).toHaveBeenCalledTimes(1);
  });

  it("restricts artifact actions to Irgats and lists only document metadata", async () => {
    const { source, host } = fixture();
    await expect(
      handleAgentApp(
        source,
        "report",
        "artifacts.write",
        { body: "Report" },
        host,
      ),
    ).rejects.toThrow("Only a Irgat");
    host.isIrgat = () => true;
    host.artifact = vi.fn(async () => artifact);
    host.artifacts = vi.fn(async () => [{ ...artifact, id: "artifact-1" }]);
    const result = await handleAgentApp(
      source,
      "list",
      "artifacts.list",
      {},
      host,
    );
    expect(result).toEqual({
      total: 1,
      offset: 0,
      artifacts: [
        {
          id: "artifact-1",
          kind: "document",
          title: artifact.title,
          updatedAt: 2,
        },
      ],
    });
    expect(host.notes).not.toHaveBeenCalled();
    await expect(
      handleAgentApp(
        source,
        "list-bad",
        "artifacts.list",
        { limit: 101 },
        host,
      ),
    ).rejects.toThrow("limit");
    await expect(
      handleAgentApp(
        source,
        "read",
        "artifacts.read",
        { id: "artifact-1" },
        host,
      ),
    ).resolves.toMatchObject({ body: note.body });
  });

  it("saves an html visual with its kind and posts it to the reply", async () => {
    const { source, host } = fixture();
    host.isIrgat = () => true;
    host.artifact = vi.fn(async () => null);
    host.saveArtifact = vi.fn(async (artifact) => ({
      ...artifact,
      createdAt: 1,
      updatedAt: 1,
    }));
    host.postArtifact = vi.fn();
    await expect(
      handleAgentApp(
        source,
        "visual",
        "artifacts.write",
        { kind: "html", title: "Build times", body: "<div>chart</div>" },
        host,
      ),
    ).resolves.toMatchObject({ kind: "html", title: "Build times" });
    expect(host.saveArtifact).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "html", body: "<div>chart</div>" }),
    );
    expect(host.postArtifact).toHaveBeenCalledWith(
      source.id,
      expect.objectContaining({ kind: "html" }),
    );
  });

  it("rejects unsupported artifact kinds before saving or posting a card", async () => {
    const { source, host } = fixture();
    host.isIrgat = () => true;
    host.artifact = vi.fn(async () => null);
    host.artifacts = vi.fn(async () => []);
    host.saveArtifact = vi.fn();
    host.postArtifact = vi.fn();
    for (const kind of ["code", "preview", "note", null]) {
      await expect(
        handleAgentApp(
          source,
          "bad",
          "artifacts.write",
          {
            kind,
            body: "Content",
          },
          host,
        ),
      ).rejects.toThrow("Unsupported artifact kind");
    }
    await expect(
      handleAgentApp(
        source,
        "bad",
        "artifacts.list",
        {
          kind: "code",
        },
        host,
      ),
    ).rejects.toThrow("Unsupported artifact kind");
    expect(host.saveArtifact).not.toHaveBeenCalled();
    expect(host.postArtifact).not.toHaveBeenCalled();
  });

  it("edits only supplied note fields and refuses missing or malformed notes", async () => {
    const { source, host } = fixture();
    const changed = await handleAgentApp(
      source,
      "edit-1",
      "notes.write",
      {
        id: "n1",
        body: "Updated body",
      },
      host,
    );
    expect(changed).toMatchObject({
      id: "n1",
      title: note.title,
      body: "Updated body",
      tags: note.tags,
    });
    expect(host.saveNote).toHaveBeenCalledWith({
      id: "n1",
      title: note.title,
      body: "Updated body",
      tags: note.tags,
    });
    await expect(
      handleAgentApp(
        source,
        "edit-2",
        "notes.write",
        {
          id: "missing",
          body: "x",
        },
        host,
      ),
    ).rejects.toThrow("Note was not found");
    await expect(
      handleAgentApp(
        source,
        "edit-3",
        "notes.write",
        {
          id: "n1",
        },
        host,
      ),
    ).rejects.toThrow("Supply title, body or tags");
    await expect(
      handleAgentApp(
        source,
        "edit-4",
        "notes.write",
        {
          id: "n1",
          tags: "work",
        },
        host,
      ),
    ).rejects.toThrow("tags must be an array");
    await expect(
      handleAgentApp(
        source,
        "create-2",
        "notes.write",
        {
          title: "Empty",
        },
        host,
      ),
    ).rejects.toThrow("body is required");
  });

  it("keeps a project Irgat to its own projects' artifacts, Claude sessions and widgets", async () => {
    const { source, host } = fixture();
    host.isIrgat = (id) => id === source.id;
    host.irgatOf = () => ({ id: "web", projects: ["/w/web"], sessionIds: [source.id, "web-2"] });
    const art = (id: string, extra: Partial<Artifact>): Artifact => ({ ...artifact, id, ...extra });
    const all = [
      art("a-web", { sourceCwd: "/w/web" }),
      art("a-own", { sourceSessionId: "web-2" }),
      art("a-other", { sourceCwd: "/w/secret", sourceSessionId: "secret-chat" }),
    ];
    host.artifacts = vi.fn(async () => all);
    host.artifact = vi.fn(async (id) => all.find((entry) => entry.id === id) ?? null);
    host.saveArtifact = vi.fn(async (input) => ({ ...artifact, ...input }));
    host.postArtifact = vi.fn();
    const listed = (await handleAgentApp(source, "l", "artifacts.list", {}, host)) as {
      artifacts: { id: string }[];
    };
    expect(listed.artifacts.map((entry) => entry.id)).toEqual(["a-web", "a-own"]);
    await expect(handleAgentApp(source, "r", "artifacts.read", { id: "a-other" }, host))
      .rejects.toThrow("not found");
    await expect(handleAgentApp(source, "w", "artifacts.write", {
      id: "a-other", kind: "document", body: "mine now",
    }, host)).rejects.toThrow("not found");
    expect(host.saveArtifact).not.toHaveBeenCalled();

    host.externalClaudeSessions = async () => [
      { sessionId: "s-web", pid: 1, cwd: "/w/web/api", name: "api", status: "idle", canMessage: true },
      { sessionId: "s-secret", pid: 2, cwd: "/w/secret", name: "secret", status: "idle", canMessage: true },
    ];
    host.messageExternalClaude = vi.fn(async () => {});
    expect(await handleAgentApp(source, "cl", "claude.list", {}, host)).toEqual({
      sessions: [{ id: "s-web", name: "api", folder: "/w/web/api", busy: false, canMessage: true }],
    });
    await expect(handleAgentApp(source, "cs", "claude.send", { session: "secret", message: "Hi" }, host))
      .rejects.toThrow("do not have access");

    // The chief keeps seeing everything.
    host.irgatOf = () => ({ id: "boss", chief: true, projects: [] });
    const boss = (await handleAgentApp(source, "l2", "artifacts.list", {}, host)) as { total: number };
    expect(boss.total).toBe(3);
  });

  it("binds a started chat to its Irgat and keeps its split beside its own projects", async () => {
    const { source, host } = fixture();
    host.isIrgat = (id) => id === source.id;
    host.irgatOf = () => ({ id: "web", projects: [source.cwd], sessionIds: [source.id] });
    host.bindStartedSession = vi.fn(async () => {});
    host.session = vi.fn(async (id) =>
      id === "other"
        ? { ...newSession("codex", "/w/secret"), id }
        : id === "mine"
          ? { ...newSession("codex", source.cwd), id }
          : null,
    );
    await expect(handleAgentApp(source, "beside", "sessions.start", {
      prompt: "Go", placement: "right", besideSessionId: "other",
    }, host)).rejects.toThrow("do not have access");
    expect(host.start).not.toHaveBeenCalled();
    await handleAgentApp(source, "ok", "sessions.start", {
      prompt: "Go", placement: "right", besideSessionId: "mine",
    }, host);
    expect(host.bindStartedSession).toHaveBeenCalledWith("app-lead-ok", "web");
    expect(host.start).toHaveBeenCalledTimes(1);
    // A remote host names the session: that id is scoped too.
    host.start = vi.fn(async () => "remote-7");
    await handleAgentApp(source, "far", "sessions.start", { prompt: "Go" }, host);
    expect(host.bindStartedSession).toHaveBeenCalledWith("app-lead-far", "web");
    expect(host.bindStartedSession).toHaveBeenCalledWith("remote-7", "web");
  });
});
