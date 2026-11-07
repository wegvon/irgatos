import { describe, expect, it } from "vitest";
import {
  appendPreparingHandoff,
  buildDeterministicHandoff,
  chooseHandoffBrief,
  wrapHandoffPrompt,
} from "./handoff";
import {
  formatHandoffInsights,
  handoffInsights,
  handoffTranscriptBlocks,
  handoffTranscriptNote,
  handoffTranscriptReadRules,
  hasHandoffTranscript,
  renderHandoffTranscript,
} from "./handoffTranscript";
import { newSession, type Block, type Session } from "./session";

let seq = 0;
const id = () => `b${++seq}`;
const user = (text: string, extra: Partial<Block> = {}): Block => ({
  id: id(),
  role: "user",
  text,
  ...extra,
});
const assistant = (text: string): Block => ({ id: id(), role: "assistant", text });
const tool = (
  title: string,
  status: string,
  output?: string,
): Block => ({
  id: id(),
  role: "tool",
  text: title,
  tool: {
    title,
    kind: "execute",
    status,
    ...(output ? { preview: { kind: "shell", output } } : {}),
  },
});

function sessionWith(blocks: Block[], extra: Partial<Session> = {}): Session {
  return {
    ...newSession("claude", "/Users/me/project"),
    title: "Fix the login bug",
    blocks,
    ...extra,
  };
}

const NOW = new Date("2026-11-07T12:00:00Z");

describe("handoff transcript file", () => {
  it("writes every message, tool call and error, oldest first", () => {
    const session = sessionWith([
      user("Why does login fail?"),
      { id: id(), role: "reasoning", text: "private thinking" },
      tool("npm test", "failed", "FAIL src/login.test.ts\nExpected 200"),
      assistant("The token check is inverted."),
      { id: id(), role: "system", text: "Provider crashed", notice: "error" },
      { id: id(), role: "system", text: "status ping" },
      user("Fix it", { attachments: [{ id: "a", name: "log.txt", mimeType: "text/plain", kind: "file", size: 1 } as never] }),
      tool("Edit src/login.ts", "completed"),
    ]);
    const text = renderHandoffTranscript({ session, from: "claude", to: "codex", now: NOW });

    expect(text).toContain("# Earlier conversation, handed off from Claude Code to Codex");
    expect(text).toContain("Chat: Fix the login bug · Project: /Users/me/project · Written: 2026-11-07T12:00:00.000Z");
    expect(text).toContain("## User\n\nWhy does login fail?");
    expect(text).toContain("- Tool failed: `npm test`\n  FAIL src/login.test.ts Expected 200");
    expect(text).toContain("## Assistant (Claude Code)\n\nThe token check is inverted.");
    expect(text).toContain("> Error: Provider crashed");
    expect(text).toContain("(Attached: log.txt)");
    expect(text).toContain("- Tool: `Edit src/login.ts`");
    expect(text).not.toContain("private thinking");
    expect(text).not.toContain("status ping");
    expect(text.indexOf("Why does login fail?")).toBeLessThan(text.indexOf("Fix it"));
  });

  it("redacts secrets before anything is written", () => {
    const session = sessionWith([
      user("use token=abc123def456 and sk-ant-REALLYSECRETKEY1234567890"),
      assistant("Got ghp_abcdefghijklmnopqrstuvwxyz0123456789"),
    ]);
    const text = renderHandoffTranscript({ session, from: "claude", to: "codex", now: NOW });
    expect(text).not.toContain("abc123def456");
    expect(text).not.toContain("REALLYSECRETKEY");
    expect(text).not.toContain("ghp_abcdefghij");
    expect(text).toContain("«redacted");
  });

  it("names who spoke across earlier handoffs and stops at the one under way", () => {
    const earlier: Block = {
      id: id(),
      role: "handoff",
      text: "recap",
      handoff: { from: "claude", to: "codex", status: "ready" },
    };
    const base = sessionWith([
      user("one"),
      assistant("from claude"),
      earlier,
      user("two"),
      assistant("from codex"),
    ]);
    const switching = {
      ...appendPreparingHandoff(base, "codex", "claude"),
    };
    switching.blocks.push(user("the new message"));
    const text = renderHandoffTranscript({ session: switching, from: "codex", to: "claude", now: NOW });

    expect(text).toContain("## Assistant (Claude Code)\n\nfrom claude");
    expect(text).toContain("--- Handed off from Claude Code to Codex ---");
    expect(text).toContain("## Assistant (Codex)\n\nfrom codex");
    expect(text).not.toContain("the new message");
  });

  it("keeps a fork's copied turns but not its first new message", () => {
    const blocks: Block[] = [
      user("copied question"),
      assistant("copied answer"),
      { id: id(), role: "system", text: "", forkPoint: { fromSessionId: "s", fromTitle: "Source" } },
      user("first message in the fork"),
    ];
    expect(handoffTranscriptBlocks(blocks).map((b) => b.text)).toEqual([
      "copied question",
      "copied answer",
    ]);
    const continued = [...blocks, assistant("reply in fork")];
    expect(handoffTranscriptBlocks(continued)).toHaveLength(5);
  });

  it("skips hidden app turns but keeps messages from other Irgats", () => {
    const session = sessionWith([
      user("hidden orchestration prompt", { internal: true }),
      user("Can you check the deploy?", { internal: true, fromIrgat: { id: "i", name: "Penduses" } }),
      assistant("Checking."),
    ]);
    const text = renderHandoffTranscript({ session, from: "claude", to: "codex", now: NOW });
    expect(text).not.toContain("hidden orchestration prompt");
    expect(text).toContain("## Message from Irgat Penduses\n\nCan you check the deploy?");
  });

  it("has nothing to write for an empty chat", () => {
    expect(hasHandoffTranscript([])).toBe(false);
    expect(hasHandoffTranscript([tool("ls", "completed")])).toBe(false);
    expect(hasHandoffTranscript([user("hi")])).toBe(true);
  });

  it("drops the oldest entries rather than growing without bound", () => {
    const blocks = Array.from({ length: 80 }, (_, i) => user(`${i} ${"x".repeat(19_990)}`));
    const text = renderHandoffTranscript({ session: sessionWith(blocks), from: "claude", to: "codex", now: NOW });
    expect(text.length).toBeLessThanOrEqual(1_000_100);
    expect(text).toMatch(/\(\d+ earlier entries omitted/);
    expect(text).toContain("79 xxx");
  });
});

describe("tried-and-failed and open questions", () => {
  it("lists failures that were never fixed and denied approvals", () => {
    const session = sessionWith([
      user("Deploy"),
      tool("npm run build", "failed", "error TS2304: Cannot find name 'x'"),
      tool("npm run build", "completed"),
      tool("fly deploy", "failed", "Error: no access token\nmore"),
      {
        id: id(),
        role: "approval",
        text: "rm -rf dist",
        tool: { title: "rm -rf dist" },
        approval: { requestId: 1, decided: "deny" },
      },
      assistant("Deploy is blocked."),
    ]);
    const insights = handoffInsights(session);
    expect(insights.failed).toEqual([
      "`fly deploy` — Error: no access token",
      "`rm -rf dist` — denied by the user",
    ]);
  });

  it("takes the questions the agent ended on, not answered ones or code", () => {
    const session = sessionWith([
      user("Set up the DB"),
      assistant("Should I use Postgres?"),
      user("Yes"),
      assistant(
        "Done.\n\n```ts\nconst ok = a ? b : c?\n```\n- Do you want seed data too?\n**Which port should it listen on?**",
      ),
    ]);
    expect(handoffInsights(session).open).toEqual([
      "Do you want seed data too?",
      "Which port should it listen on?",
    ]);

    const answered = sessionWith([...session.blocks, user("No seed, port 5432")]);
    expect(handoffInsights(answered).open).toEqual([]);
  });

  it("includes a question card still waiting for an answer", () => {
    const session = sessionWith([user("go"), assistant("Working.")], {
      pendingQuestion: {
        requestId: 1,
        questions: [
          { id: "q", prompt: "Which branch should I use?", multiSelect: false, allowCustom: true, options: [] },
        ],
      },
    });
    expect(handoffInsights(session).open).toEqual(["Which branch should I use?"]);
  });

  it("writes nothing when the chat shows neither", () => {
    const session = sessionWith([user("hi"), assistant("Hello.")]);
    expect(formatHandoffInsights(handoffInsights(session))).toBe("");
    expect(buildDeterministicHandoff(session)).not.toMatch(/Tried and did not work|Open questions/);
  });

  it("adds both sections to the recap, also after an agent-written recap", () => {
    const session = sessionWith([
      user("Run the tests"),
      tool("pnpm test", "failed", "1 failing"),
      assistant("Tests fail in auth. Should I skip the flaky one?"),
    ]);
    const brief = buildDeterministicHandoff(session);
    expect(brief).toContain("## Tried and did not work\n- `pnpm test` — 1 failing");
    expect(brief).toContain("## Open questions\n- Tests fail in auth. Should I skip the flaky one?");

    const agent = chooseHandoffBrief(
      "## Session so far\n- Ran tests, auth fails.\n\n## Open questions\n- Skip the flaky test?",
      session,
    );
    expect(agent).toContain("## Tried and did not work");
    expect(agent.match(/## Open questions/g)).toHaveLength(1);
  });

  it("keeps the recap short", () => {
    const session = sessionWith([
      ...Array.from({ length: 10 }, (_, i) => tool(`cmd-${i} ${"y".repeat(150)}`, "failed", "boom")),
      user("x".repeat(5_000)),
      assistant(`${"z".repeat(5_000)}\nWhat next?`),
    ]);
    expect(buildDeterministicHandoff(session).length).toBeLessThan(2_700);
  });
});

describe("pointing the new agent at the file", () => {
  it("ends the recap with the path and a read-only-if-needed note", () => {
    const prompt = wrapHandoffPrompt(
      "## Session so far\nUser: fix it",
      "claude",
      "continue",
      [],
      "/var/folders/x/T/irgatos-handoff/handoff-s1.md",
    );
    expect(prompt).toContain(
      `User: fix it\n\n${handoffTranscriptNote("/var/folders/x/T/irgatos-handoff/handoff-s1.md")}\n</handoff>`,
    );
    expect(prompt).toContain("Read it only when the recap above is not enough.");
  });

  it("leaves the prompt unchanged without a file", () => {
    expect(wrapHandoffPrompt("recap", "claude", "go")).not.toContain("transcript");
  });

  it("lets Claude read the transcript folder, under both macOS spellings", () => {
    expect(handoffTranscriptReadRules("/var/folders/ab/T/irgatos-handoff/")).toEqual([
      "Read(//var/folders/ab/T/irgatos-handoff/**)",
      "Read(//private/var/folders/ab/T/irgatos-handoff/**)",
    ]);
    expect(handoffTranscriptReadRules("/home/me/tmp/irgatos-handoff")).toEqual([
      "Read(//home/me/tmp/irgatos-handoff/**)",
    ]);
    expect(handoffTranscriptReadRules("C:\\Temp\\irgatos-handoff")).toEqual([]);
  });
});
