// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Automation } from "../../automations/model/automations";
import {
  createIrgat,
  findIrgat,
  updateIrgat,
  type Irgat,
} from "../../irgats/model/irgat";
import type { IrgatFiles } from "../../irgats/model/irgatFiles";
import type { Habit, updateHabits } from "../../irgats/model/irgatHabits";
import type { IrgatTask, updateTasks } from "../../irgats/model/irgatTasks";
import { newSession, type Session } from "../../sessions/model/session";
import { VOICE_SETTINGS_DEFAULTS } from "../../voice/model/voiceSettings";
import { LIVE_SETTINGS_DEFAULTS } from "../../voice/live/liveSettings";
import type {
  WebAgents,
  WebAutomations,
  WebIrgatDetail,
  WebNextPrompt,
  WebSpokenReply,
} from "./protocol";
import {
  handleWebAccess,
  webAccessDefaults,
  type WebAccessDeps,
} from "./webAccess";
import {
  WEB_AGENTS_READS,
  WEB_AGENTS_WRITES,
  type WebAgentsDeps,
} from "./webAccessAgents";

function stored(id: string, patch: Partial<Session> = {}): Session {
  return { ...newSession("claude", "/Users/me/code/shop"), id, ...patch };
}

function automation(patch: Partial<Automation> = {}): Automation {
  return {
    id: "a1",
    name: "Morning triage",
    prompt: "Look at new issues",
    harness: "claude",
    model: "opus",
    cwd: "/Users/me/code/shop",
    workspaceMode: "current",
    reuseSession: false,
    runtimeMode: "supervised",
    triggerKind: "time",
    triggerEvent: "",
    scheduleKind: "daily",
    minute: 0,
    time: "09:00",
    dayOfWeek: 1,
    missedRunGraceMinutes: 30,
    enabled: true,
    nextRunAt: 5_000,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}

function files(memory = ""): IrgatFiles {
  return {
    id: "x",
    dir: "/data",
    soul: "# Soul\n",
    soulHash: "h1",
    memory,
    memoryHash: "m1",
    memoryPath: "/data/MEMORY.md",
    topics: [],
  };
}

/** A Mac with these chats open and one automation. */
function mac(open: Session[], automations: Automation[] = [automation()]) {
  const sessions = [...open];
  let memory = "# Memory\n- 2026-10-01 · Turel likes short replies\n";
  const agents: WebAgentsDeps = {
    outside: vi.fn(async () => [
      {
        sessionId: "ext-1",
        pid: 4,
        cwd: "/Users/me/code/site",
        status: "waiting",
        canMessage: true,
      },
    ]),
    interruptedIds: () => new Set<string>(),
    automations: {
      list: vi.fn(async () => automations),
      runs: vi.fn(async () => []),
      setEnabled: vi.fn(async () => {}),
      run: vi.fn(async () => {}),
    },
    irgats: {
      create: () => createIrgat(),
      files: vi.fn(async () => files(memory)),
      saveSoul: vi.fn(async () => "h2"),
      forget: vi.fn(async (_id, edit: (text: string) => string) => {
        memory = edit(memory);
      }),
      setModel: vi.fn(),
      setMode: vi.fn(),
      habits: vi.fn(async () => []),
      habitCommand: vi.fn(async () => {}),
    },
    voice: {
      settings: () => ({ ...VOICE_SETTINGS_DEFAULTS }),
      liveReady: async () => true,
      summarize: vi.fn(async () => "Kısa özet."),
      parts: vi.fn(async (text: string) => [text]),
      synthesize: vi.fn(async () => "UklGRg=="),
      dictateStart: vi.fn(async () => "s1"),
      dictateChunk: vi.fn(async () => "Merhaba"),
      dictateFinish: vi.fn(async () => "Merhaba."),
      nextPrompt: vi.fn(
        async (): Promise<string | null> => "Testleri çalıştır.",
      ),
    },
    live: {
      host: () => null,
      token: async () => "auth_tokens/t",
      settings: () => ({ ...LIVE_SETTINGS_DEFAULTS }),
      instruction: async () => ({ text: "", memoryTool: false }),
      tools: () => ({ saveNote: async () => ({ created: true }) }),
    },
  };
  const deps: WebAccessDeps = {
    ...webAccessDefaults,
    sessions: () => sessions,
    submit: vi.fn(() => true),
    approve: vi.fn(),
    answerSecretApproval: vi.fn(async () => undefined),
    answer: vi.fn(),
    stop: vi.fn(),
    launch: vi.fn(async () => {}),
    irgatHost: {
      home: async () => "/Users/me",
      load: vi.fn(
        async (id: string) => sessions.find((entry) => entry.id === id) ?? null,
      ),
      create: (cwd) => newSession("claude", cwd),
      add: vi.fn((session: Session) => void sessions.push(session)),
    },
    irgatsEnabled: () => true,
    saveSession: vi.fn(async (session: Session) => ({ id: session.id })),
    rename: vi.fn(async () => {}),
    remove: vi.fn(async () => true),
    projects: () => ["/Users/me/code/shop", "/Users/me/code/site"],
    harnesses: () => ["claude", "codex"],
    agents,
  };
  return { deps, agents, sessions, memory: () => memory };
}

function irgat(patch: Partial<Irgat> = {}): Irgat {
  const created = createIrgat(["/Users/me/code/shop"]);
  updateIrgat(created.id, (current) => ({ ...current, ...patch }));
  return findIrgat(created.id)!;
}

beforeEach(() => localStorage.clear());

describe("Fleet agents on the web page", () => {
  it("draws the Agent Tree and lists Claude Code outside Irgatos", async () => {
    const now = Date.now();
    const { deps } = mac([
      stored("s1", {
        title: "Fix the login form",
        busy: true,
        blocks: [{ id: "u", role: "user", text: "Fix it", sentAt: now }],
      }),
    ]);

    const result = (await handleWebAccess(deps, "agents", {
      window: "24h",
    })) as WebAgents;

    expect(result.window).toBe("24h");
    expect(result.agents[0]).toMatchObject({ id: "irgatos", depth: 0 });
    expect(result.agents[1]).toMatchObject({
      id: "s1",
      depth: 1,
      status: "running",
      sessionId: "s1",
    });
    expect(result.summary).toMatchObject({ total: 1, running: 1 });
    expect(result.outside).toEqual([
      {
        id: "ext-1",
        name: "site",
        folder: "/Users/me/code/site",
        status: "waiting",
      },
    ]);
  });

  it("asks the Mac to update when it has no agents support", async () => {
    const { deps } = mac([]);
    delete deps.agents;
    await expect(handleWebAccess(deps, "agents", {})).rejects.toThrow(
      "Update Irgatos on your Mac first.",
    );
  });
});

describe("automations on the web page", () => {
  it("lists them with their trigger and place, enabled first", async () => {
    const { deps } = mac(
      [],
      [
        automation({ id: "off", name: "Archive", enabled: false }),
        automation(),
      ],
    );
    const result = (await handleWebAccess(
      deps,
      "automations",
      {},
    )) as WebAutomations;
    expect(result.automations.map((entry) => entry.id)).toEqual(["a1", "off"]);
    // The clock follows the user's locale, so build the expected label the same way.
    const nine = new Date(2000, 0, 1, 9, 0).toLocaleTimeString(undefined, {
      hour: "numeric",
      minute: "2-digit",
    });
    expect(result.automations[0]).toMatchObject({
      place: "shop",
      trigger: `Daily at ${nine}`,
      nextRunAt: 5_000,
    });
    // A paused one has no next run.
    expect(result.automations[1]!.nextRunAt).toBe(0);
  });

  it("runs one now and turns it off and on", async () => {
    const { deps, agents } = mac([]);
    await handleWebAccess(deps, "automationRun", { id: "a1" });
    expect(agents.automations.run).toHaveBeenCalledWith(
      expect.objectContaining({ id: "a1" }),
    );
    await handleWebAccess(deps, "automationEnabled", {
      id: "a1",
      enabled: false,
    });
    expect(agents.automations.setEnabled).toHaveBeenCalledWith(
      expect.objectContaining({ id: "a1" }),
      false,
    );
    await expect(
      handleWebAccess(deps, "automationRun", { id: "gone" }),
    ).rejects.toThrow("That automation no longer exists.");
  });
});

describe("Irgat settings on the web page", () => {
  it("shows its look, model, projects, soul and memory", async () => {
    const crab = irgat({ name: "Crab", sessionId: "main" });
    const { deps } = mac([stored("main", { runtimeMode: "auto" })]);

    const detail = (await handleWebAccess(deps, "irgat", {
      irgatId: crab.id,
    })) as WebIrgatDetail;

    expect(detail).toMatchObject({
      id: crab.id,
      name: "Crab",
      sessionId: "main",
      harness: "claude",
      runtimeMode: "auto",
      projects: [{ path: "/Users/me/code/shop", label: "shop" }],
      showSessions: false,
      groupInFolder: false,
      soul: "# Soul\n",
      agents: [],
    });
    expect(detail.memory).toEqual([
      {
        index: 1,
        text: "Turel likes short replies",
        date: "2026-10-01",
        struck: false,
      },
    ]);
  });

  it("lists its habits, live ones first, and passes commands on", async () => {
    const crab = irgat({ sessionId: "main" });
    const { deps, agents } = mac([stored("main")]);
    const schedule = {
      scheduleKind: "daily" as const,
      time: "09:00",
      minute: 0,
      dayOfWeek: 1,
    };
    vi.mocked(agents.irgats.habits).mockResolvedValue([
      {
        id: "done",
        name: "Book the table",
        instructions: "Book it.",
        schedule: { ...schedule, scheduleKind: "once", date: "2026-10-05" },
        enabled: false,
        createdAt: 0,
        nextRunAt: 0,
        finishedAt: 5,
        runs: [{ at: 4, durationMs: 1, outcome: "posted", report: "Booked." }],
      },
      {
        id: "digest",
        name: "Morning digest",
        instructions: "Sum up.",
        schedule,
        enabled: true,
        createdAt: 0,
        nextRunAt: 9,
      },
    ]);

    const detail = (await handleWebAccess(deps, "irgat", {
      irgatId: crab.id,
    })) as WebIrgatDetail;
    expect(detail.habits.map((habit) => [habit.id, habit.state])).toEqual([
      ["digest", "scheduled"],
      ["done", "finished"],
    ]);
    expect(detail.habits[1].last).toEqual({
      at: 4,
      outcome: "posted",
      detail: "Booked.",
    });

    await handleWebAccess(deps, "irgatHabit", {
      irgatId: crab.id,
      habitId: "digest",
      command: "pause",
    });
    expect(agents.irgats.habitCommand).toHaveBeenCalledWith(
      crab.id,
      "digest",
      "pause",
    );
    await expect(
      handleWebAccess(deps, "irgatHabit", {
        irgatId: crab.id,
        habitId: "digest",
        command: "explode",
      }),
    ).rejects.toThrow("Unknown habit command");
  });

  it("creates an Irgat with its chat ready", async () => {
    const { deps, sessions } = mac([]);
    const { irgatId, sessionId } = (await handleWebAccess(
      deps,
      "irgatCreate",
      {},
    )) as { irgatId: string; sessionId: string };
    expect(findIrgat(irgatId)?.sessionId).toBe(sessionId);
    expect(sessions.map((entry) => entry.id)).toEqual([sessionId]);
  });

  it("changes its name, look, projects, switches, model and permissions", async () => {
    const crab = irgat({ sessionId: "main" });
    const { deps, agents } = mac([stored("main")]);

    await handleWebAccess(deps, "irgatUpdate", {
      irgatId: crab.id,
      name: "Yengeç",
      addProject: "/Users/me/code/site",
      removeProject: "/Users/me/code/shop",
      showSessions: false,
      groupInFolder: true,
      harness: "codex",
      mode: "full-access",
    });

    expect(findIrgat(crab.id)).toMatchObject({
      name: "Yengeç",
      projects: ["/Users/me/code/site"],
      showStartedSessionsInSidebar: false,
      useSidebarFolders: true,
    });
    expect(agents.irgats.setModel).toHaveBeenCalledWith(
      "main",
      "codex",
      expect.any(String),
    );
    expect(agents.irgats.setMode).toHaveBeenCalledWith("main", "full-access");
    await expect(
      handleWebAccess(deps, "irgatUpdate", {
        irgatId: crab.id,
        addProject: "/etc",
      }),
    ).rejects.toThrow("Pick one of your projects.");
    await expect(
      handleWebAccess(deps, "irgatUpdate", { irgatId: crab.id, mode: "god" }),
    ).rejects.toThrow("Pick one of the permission modes.");
  });

  it("saves the soul unless it changed on the Mac meanwhile", async () => {
    const crab = irgat();
    const { deps, agents } = mac([]);
    await handleWebAccess(deps, "irgatSoul", {
      irgatId: crab.id,
      soul: "# Soul\nBe brief.\n",
      was: "# Soul\n",
    });
    expect(agents.irgats.saveSoul).toHaveBeenCalledWith(
      crab.id,
      "# Soul\nBe brief.\n",
      "h1",
    );
    await expect(
      handleWebAccess(deps, "irgatSoul", {
        irgatId: crab.id,
        soul: "x",
        was: "older",
      }),
    ).rejects.toThrow("changed on your Mac");
  });

  it("forgets only the fact the phone showed", async () => {
    const crab = irgat();
    const { deps, memory } = mac([]);
    await expect(
      handleWebAccess(deps, "irgatForget", {
        irgatId: crab.id,
        index: 1,
        text: "Something else",
      }),
    ).rejects.toThrow("Its memory changed");
    expect(memory()).toContain("short replies");
    await handleWebAccess(deps, "irgatForget", {
      irgatId: crab.id,
      index: 1,
      text: "Turel likes short replies",
    });
    expect(memory()).toBe("# Memory\n");
  });
});

/** A habits.json / tasks.json held in memory, changed the way the files are. */
function ledgers(agents: WebAgentsDeps) {
  let habits: Habit[] = [];
  let tasks: IrgatTask[] = [];
  agents.irgats.updateHabits = (async (_id, change) => {
    const { habits: next, result } = change(habits);
    habits = next;
    return result;
  }) as typeof updateHabits;
  agents.irgats.updateTasks = (async (_id, change) => {
    const { tasks: next, result } = change(tasks);
    tasks = next;
    return result;
  }) as typeof updateTasks;
  return { habits: () => habits, tasks: () => tasks };
}

describe("Irgat files, habits and tasks for the MCP orchestrator", () => {
  it("saves STATE.md and PLAYBOOK.md over their hashes, within 24 KB", async () => {
    const crab = irgat();
    const { deps, agents } = mac([]);
    const saveFile = vi.fn(async () => "h3");
    agents.irgats.saveFile = saveFile;
    vi.mocked(agents.irgats.files).mockResolvedValue({
      ...files(),
      state: "old state",
      stateHash: "s1",
      playbook: "",
      playbookHash: "p1",
    });

    await handleWebAccess(deps, "irgatSoul", {
      irgatId: crab.id,
      file: "state",
      text: "# State\nAll green.\n",
      was: "old state",
    });
    await handleWebAccess(deps, "irgatSoul", {
      irgatId: crab.id,
      file: "playbook",
      text: "# Playbook\n",
    });
    expect(saveFile.mock.calls).toEqual([
      [crab.id, "state", "# State\nAll green.\n", "s1"],
      [crab.id, "playbook", "# Playbook\n", "p1"],
    ]);
    expect(agents.irgats.saveSoul).not.toHaveBeenCalled();

    await expect(
      handleWebAccess(deps, "irgatSoul", {
        irgatId: crab.id,
        file: "state",
        text: "x",
        was: "older",
      }),
    ).rejects.toThrow("STATE.md changed");
    await expect(
      handleWebAccess(deps, "irgatSoul", {
        irgatId: crab.id,
        file: "playbook",
        text: "x".repeat(25 * 1024),
      }),
    ).rejects.toThrow("under 24 KB");
    await expect(
      handleWebAccess(deps, "irgatSoul", { irgatId: crab.id, file: "memory", text: "x" }),
    ).rejects.toThrow("soul, state or playbook");
    expect(saveFile).toHaveBeenCalledTimes(2);
  });

  it("creates a habit, gives it a free hand and deletes it", async () => {
    const crab = irgat();
    const { deps, agents } = mac([]);
    const store = ledgers(agents);

    const { habitId } = (await handleWebAccess(deps, "irgatHabit", {
      irgatId: crab.id,
      command: "create",
      name: "CI check",
      instructions: "Look at CI.",
      schedule: { kind: "weekdays", time: "08:30" },
      readOnly: true,
      enabled: false,
    })) as { habitId: string };
    expect(store.habits()).toMatchObject([
      {
        id: habitId,
        name: "CI check",
        readOnly: true,
        enabled: false,
        schedule: { scheduleKind: "weekdays", time: "08:30" },
      },
    ]);
    expect(store.habits()[0].freeHand).toBeUndefined();

    await handleWebAccess(deps, "irgatHabit", {
      irgatId: crab.id,
      command: "setFreeHand",
      habitId,
      freeHand: true,
    });
    expect(store.habits()[0].freeHand).toBe(true);
    await expect(
      handleWebAccess(deps, "irgatHabit", {
        irgatId: crab.id,
        command: "setFreeHand",
        habitId,
      }),
    ).rejects.toThrow("freeHand must be true or false");

    await handleWebAccess(deps, "irgatHabit", {
      irgatId: crab.id,
      command: "delete",
      habitId,
    });
    expect(store.habits()).toEqual([]);
    await expect(
      handleWebAccess(deps, "irgatHabit", {
        irgatId: crab.id,
        command: "delete",
        habitId,
      }),
    ).rejects.toThrow("That habit is gone");
    await expect(
      handleWebAccess(deps, "irgatHabit", {
        irgatId: crab.id,
        command: "create",
        name: "Bad",
        instructions: "x",
        schedule: { kind: "every-5-minutes" },
      }),
    ).rejects.toThrow("schedule.kind");
    expect(agents.irgats.habitCommand).not.toHaveBeenCalled();
  });

  it("adds tasks and settles them with notes and wake times", async () => {
    const crab = irgat();
    const { deps, agents } = mac([]);
    const store = ledgers(agents);
    const taskCommand = vi.fn(async () => undefined);
    agents.irgats.taskCommand = taskCommand;

    const { task } = (await handleWebAccess(deps, "irgatTask", {
      irgatId: crab.id,
      command: "add",
      title: "Watch the deploy",
      target: "shop",
      nextStep: "Check the logs",
      priority: "high",
      status: "done",
    })) as { task: IrgatTask };
    expect(task).toMatchObject({
      title: "Watch the deploy",
      target: "shop",
      nextStep: "Check the logs",
      priority: "high",
      status: "active",
    });
    const { task: later } = (await handleWebAccess(deps, "irgatTask", {
      irgatId: crab.id,
      command: "add",
      title: "Ping back",
      wakeAt: "2h",
    })) as { task: IrgatTask };
    expect(later.status).toBe("waiting_time");

    await handleWebAccess(deps, "irgatTask", {
      irgatId: crab.id,
      command: "snooze",
      taskId: task.id,
      wakeAt: "30m",
    });
    expect(store.tasks()[0]).toMatchObject({ status: "waiting_time" });
    await handleWebAccess(deps, "irgatTask", {
      irgatId: crab.id,
      command: "done",
      taskId: task.id,
      note: "Deployed fine.",
    });
    await handleWebAccess(deps, "irgatTask", {
      irgatId: crab.id,
      command: "cancel",
      taskId: later.id,
      note: "Not needed.",
    });
    expect(store.tasks().map((entry) => [entry.status, entry.lastNote])).toEqual([
      ["done", "Deployed fine."],
      ["cancelled", "Not needed."],
    ]);
    expect(taskCommand).not.toHaveBeenCalled();

    // A note alone snoozes for the panel's hour.
    const before = Date.now();
    const { task: snoozed } = (await handleWebAccess(deps, "irgatTask", {
      irgatId: crab.id,
      command: "snooze",
      taskId: later.id,
      note: "Try again later.",
    })) as { task: IrgatTask };
    expect(snoozed).toMatchObject({ status: "waiting_time", lastNote: "Try again later." });
    const wait = Date.parse(snoozed.wakeAt!) - before;
    expect(wait).toBeGreaterThanOrEqual(60 * 60_000 - 1_000);
    expect(wait).toBeLessThanOrEqual(60 * 60_000 + 1_000);

    // The bare quick actions keep the panel's path.
    await handleWebAccess(deps, "irgatTask", {
      irgatId: crab.id,
      command: "snooze",
      taskId: task.id,
    });
    expect(taskCommand).toHaveBeenCalledWith(crab.id, task.id, "snooze");

    await expect(
      handleWebAccess(deps, "irgatTask", { irgatId: crab.id, command: "add" }),
    ).rejects.toThrow("title");
    await expect(
      handleWebAccess(deps, "irgatTask", {
        irgatId: crab.id,
        command: "done",
        taskId: "nope",
        note: "x",
      }),
    ).rejects.toThrow("That task is gone");
  });
});

describe("voice on the web page", () => {
  const replied = (text: string) =>
    stored("s1", {
      blocks: [
        { id: "u", role: "user", text: "Ne yaptın?" },
        { id: "a", role: "assistant", text },
      ],
    });

  it("reads the Gemini summary of the last reply when the Mac does", async () => {
    const { deps, agents } = mac([replied("Uzun bir yanıt.")]);
    const result = (await handleWebAccess(deps, "voiceReply", {
      sessionId: "s1",
    })) as WebSpokenReply;
    expect(result).toEqual({ parts: ["Kısa özet."], summarized: true });
    expect(agents.voice.summarize).toHaveBeenCalledWith(
      "Uzun bir yanıt.",
      "tr-TR",
    );
  });

  it("falls back to the reply itself without a summary", async () => {
    const { deps, agents } = mac([replied("**Bitti.** Testler geçti.")]);
    agents.voice.summarize = vi.fn(async () => null);
    const result = (await handleWebAccess(deps, "voiceReply", {
      sessionId: "s1",
    })) as WebSpokenReply;
    expect(result).toEqual({
      parts: ["Bitti. Testler geçti."],
      summarized: false,
    });
  });

  it("hands the phone the Mac's next-message suggestion for the last reply", async () => {
    const { deps, agents } = mac([replied("Bitti. Test edeyim mi?")]);
    const result = (await handleWebAccess(deps, "nextPrompt", {
      sessionId: "s1",
    })) as WebNextPrompt;
    expect(result).toEqual({ replyId: "a", text: "Testleri çalıştır." });
    expect(agents.voice.nextPrompt).toHaveBeenCalledWith(
      { id: "a", text: "Bitti. Test edeyim mi?", prompts: ["Ne yaptın?"] },
      "s1",
    );
  });

  it("suggests nothing while the chat is working", async () => {
    const { deps, agents } = mac([
      stored("s1", {
        busy: true,
        blocks: [{ id: "u", role: "user", text: "Ne yaptın?" }],
      }),
    ]);
    expect(
      await handleWebAccess(deps, "nextPrompt", { sessionId: "s1" }),
    ).toEqual({ replyId: null, text: null });
    expect(agents.voice.nextPrompt).not.toHaveBeenCalled();
  });

  it("passes dictation through to the Mac's speech service", async () => {
    const { deps, agents } = mac([]);
    expect(await handleWebAccess(deps, "dictateStart", {})).toEqual({
      session: "s1",
    });
    expect(
      await handleWebAccess(deps, "dictateChunk", {
        session: "s1",
        pcm: "AA==",
      }),
    ).toEqual({ text: "Merhaba" });
    expect(agents.voice.dictateChunk).toHaveBeenCalledWith("s1", "AA==");
    expect(
      await handleWebAccess(deps, "dictateFinish", { session: "s1" }),
    ).toEqual({ text: "Merhaba." });
  });
});

describe("the Mac's server", () => {
  it("lets every one of these calls through, reads as GET and writes as POST", () => {
    const rust = readFileSync("src-tauri/src/web_access.rs", "utf8");
    const list = (name: string) =>
      [
        ...(
          rust.match(new RegExp(`const ${name}[^=]*= \\[([^\\]]*)\\]`))?.[1] ??
          ""
        ).matchAll(/"(\w+)"/g),
      ].map((match) => match[1]);
    expect(list("READ_ACTIONS")).toEqual(
      expect.arrayContaining([...WEB_AGENTS_READS]),
    );
    expect(list("WRITE_ACTIONS")).toEqual(
      expect.arrayContaining([...WEB_AGENTS_WRITES]),
    );
  });
});
