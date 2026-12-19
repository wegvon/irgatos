import { describe, expect, it, vi } from "vitest";
import { newSession } from "./session";
import {
  INTERACTIVE_QUESTION_RULES,
  answerTextQuestion,
  TEXT_QUESTION_ID,
  textQuestion,
  turnAwaitsAnswer,
  textQuestionAnswer,
} from "./interactiveQuestion";
const session = (text: string) => ({
  ...newSession("codex", "/repo"),
  blocks: [{ id: "answer", role: "assistant" as const, text }],
});

describe("interactive questions for providers without a question tool", () => {
  it("renders numbered or lettered choices and sends the selected meaning", () => {
    for (const text of [
      "Boss, hangisi olsun?\n1. Hemen uygula\n2. Bekle",
      "Boss, hangisi olsun?\nA) Hemen uygula\nB) Bekle",
    ]) {
      const prompt = textQuestion(session(text))!;
      expect(prompt.questions[0].options).toEqual([
        { id: "1", label: "Hemen uygula" },
        { id: "2", label: "Bekle" },
      ]);
      expect(
        textQuestionAnswer(prompt, {
          kind: "answered",
          answers: { answer: ["2"] },
        }),
      ).toBe("Boss, hangisi olsun?\nBekle");
      expect(textQuestionAnswer(prompt, { kind: "skipped" })).toContain(
        "onay verdiğimi varsayma",
      );
    }
  });
  it("does not turn plans, code, credentials or answered questions into decisions", () => {
    expect(
      textQuestion(session("Yapılacaklar:\n1. Derle\n2. Test et")),
    ).toBeUndefined();
    expect(
      textQuestion(session("Parolan hangisi?\n1. A\n2. B")),
    ).toBeUndefined();
    expect(
      textQuestion(session("Örnek?\n```\n1. A\n2. B\n```")),
    ).toBeUndefined();
    expect(
      textQuestion({ ...session("Hangisi?\n1. A\n2. B"), busy: true }),
    ).toBeUndefined();
    const answered = session("Hangisi?\n1. A\n2. B");
    expect(
      textQuestion({
        ...answered,
        blocks: [...answered.blocks, { id: "reply", role: "user", text: "B" }],
      }),
    ).toBeUndefined();
  });
  it("retains custom answers and never replaces a native question", () => {
    const original = session("Hangisi?\n1. A\n2. B");
    const prompt = textQuestion(original)!;
    expect(
      textQuestionAnswer(prompt, {
        kind: "answered",
        answers: {},
        custom: { answer: "Daha sonra" },
      }),
    ).toContain("Daha sonra");
    expect(
      textQuestion({ ...original, pendingQuestion: prompt }),
    ).toBeUndefined();
  });
});

describe("interactive question rules", () => {
  it("asks for visible findings before any question, every turn", () => {
    const rules = INTERACTIVE_QUESTION_RULES;
    const visible = rules.indexOf(
      "write your findings, answer or report as visible text",
    );
    expect(visible).toBeGreaterThan(-1);
    expect(rules).toContain("The user sees none of your thinking");
    expect(rules).toContain("never keep findings in your thinking");
    // Said before the rule to ask through the question tool.
    expect(visible).toBeLessThan(rules.indexOf("Ask every user question"));
  });
});

describe("questions parsed from a reply, outside the chat", () => {
  const asked = { ...session("Which database?\n1. SQLite (Recommended)\n2. Postgres"), id: "s1" };

  it("holds a finished turn that ended on one", () => {
    expect(turnAwaitsAnswer(asked)).toBe(true);
    expect(turnAwaitsAnswer({ ...asked, busy: true })).toBe(true);
    expect(turnAwaitsAnswer(session("Done. All tests pass."))).toBe(false);
  });

  it("answers it as the next turn, and leaves tool questions alone", () => {
    const submit = vi.fn();
    const reply = { kind: "answered" as const, answers: { answer: ["2"] } };
    expect(answerTextQuestion([asked], "s1", TEXT_QUESTION_ID, reply, submit)).toBe(true);
    expect(submit).toHaveBeenCalledWith("s1", "Which database?\nPostgres", []);
    expect(answerTextQuestion([asked], "s1", 7, reply, submit)).toBe(false);
    const tool = {
      ...asked,
      pendingQuestion: { requestId: TEXT_QUESTION_ID, questions: [] },
    };
    expect(answerTextQuestion([tool], "s1", TEXT_QUESTION_ID, reply, submit)).toBe(false);
    expect(submit).toHaveBeenCalledTimes(1);
  });
});
