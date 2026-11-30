import { describe, expect, it } from "vitest";
import { questionFromPermission } from "./antigravityProtocol";

// Shapes recorded from agy-acp 1.4.5 (Gemini 4 Argon), 30 Nov 2026.
const QUESTION = {
  sessionId: "a5cd9986-620b-4628-8fbe-949079364c16",
  toolCall: {
    toolCallId: "interaction_3f5ec3ed",
    status: "pending",
    title: "Hangi seçeneği tercih edersiniz?",
    rawInput: {},
  },
  options: [
    { optionId: "1", name: "Seçenek A (Önerilen)", kind: "allow_once" },
    { optionId: "2", name: "Seçenek B", kind: "allow_once" },
  ],
};

const COMMAND = {
  sessionId: "2e5080d0-9f1c-4b03-add3-fe6334854b56",
  toolCall: {
    toolCallId: "254457d762084a8cb62cc73af4b8464c",
    kind: "execute",
    status: "pending",
    title: "ls -la",
    rawInput: { CommandLine: "ls -la", Cwd: "/tmp", WaitMsBeforeAsync: 2000 },
  },
  options: [
    { optionId: "allow_always", name: "Allow Always (risky)", kind: "allow_always" },
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
  ],
};

describe("Antigravity's question to the user", () => {
  it("is an interaction whose options are the answers", () => {
    expect(questionFromPermission(QUESTION)).toEqual({
      id: "interaction_3f5ec3ed",
      prompt: "Hangi seçeneği tercih edersiniz?",
      multiSelect: false,
      allowCustom: true,
      options: [
        {
          id: "1",
          label: "Seçenek A",
          wireLabel: "Seçenek A (Önerilen)",
          recommended: true,
        },
        { id: "2", label: "Seçenek B" },
      ],
    });
  });

  it("is never a command, and needs a question and choices", () => {
    expect(questionFromPermission(COMMAND)).toBeNull();
    expect(questionFromPermission({ ...QUESTION, options: [] })).toBeNull();
    expect(
      questionFromPermission({
        ...QUESTION,
        toolCall: { ...QUESTION.toolCall, title: " " },
      }),
    ).toBeNull();
    expect(questionFromPermission(undefined)).toBeNull();
  });
});
