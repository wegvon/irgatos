import { describe, expect, it, vi } from "vitest";
import type { Block } from "../../sessions/model/session";
import type { UserQuestionPrompt } from "../../sessions/model/userQuestion";
import {
  approvalAsk,
  approvalDecision,
  matchAnswer,
  questionAsk,
  questionText,
  voiceLang,
} from "./voiceAsk";

const prompt: UserQuestionPrompt = {
  requestId: 7,
  questions: [
    {
      id: "q1",
      prompt: "Hangi projeye bakayım?",
      multiSelect: false,
      allowCustom: false,
      options: [
        { id: "a", label: "idealbulut" },
        { id: "b", label: "localai" },
      ],
    },
    {
      id: "q2",
      prompt: "Ne zaman?",
      multiSelect: false,
      allowCustom: true,
      options: [{ id: "now", label: "Şimdi" }],
    },
  ],
};

describe("approvalDecision", () => {
  it("hears yes and no in Turkish and English", () => {
    expect(approvalDecision("Evet.")).toBe("allow");
    expect(approvalDecision("tamam izin ver")).toBe("allow");
    expect(approvalDecision("Hayır")).toBe("deny");
    expect(approvalDecision("izin verme")).toBe("deny");
    expect(approvalDecision("yapma")).toBe("deny");
    expect(approvalDecision("yes go ahead")).toBe("allow");
    expect(approvalDecision("no")).toBe("deny");
  });

  it("asks again for anything else", () => {
    expect(approvalDecision("hmm bilemedim")).toBeNull();
    expect(approvalDecision("evet hayır")).toBeNull();
  });
});

describe("matchAnswer", () => {
  it("matches by number, ordinal or label", () => {
    const question = prompt.questions[0];
    expect(matchAnswer(question, "2")).toEqual({ ids: ["b"] });
    expect(matchAnswer(question, "ikincisi")).toEqual({ ids: ["b"] });
    expect(matchAnswer(question, "idealbulut olsun")).toEqual({ ids: ["a"] });
    expect(matchAnswer(question, "bambaşka bir şey")).toBeNull();
  });

  it("takes the user's own words where allowed", () => {
    expect(matchAnswer(prompt.questions[1], "yarın sabah")).toEqual({
      ids: [],
      custom: "yarın sabah",
    });
  });
});

describe("questionAsk", () => {
  it("asks each question in turn and replies once all are answered", () => {
    const reply = vi.fn();
    const collected = new Map();
    const first = questionAsk(prompt, "Asistan", "tr", collected, reply)!;
    expect(first.text).toContain("Asistan 2 soru soruyor");
    expect(first.text).toContain("1: idealbulut");
    expect(first.answer("olmayan")).toContain("eşleştiremedim");
    expect(first.answer("bir")).toBeNull();
    expect(reply).not.toHaveBeenCalled();
    const second = questionAsk(prompt, "Asistan", "tr", collected, reply)!;
    expect(second.id).not.toBe(first.id);
    expect(second.answer("şimdi")).toBeNull();
    expect(reply).toHaveBeenCalledWith({ kind: "answered", answers: { q1: ["a"], q2: ["now"] } });
    expect(questionAsk(prompt, "Asistan", "tr", collected, reply)).toBeNull();
  });
});

describe("approvalAsk", () => {
  it("reads the step and settles it on yes or no", () => {
    const decide = vi.fn();
    const block = {
      id: "b1",
      role: "tool",
      text: "",
      tool: { title: "Run strings on the app" },
      approval: { requestId: 3 },
    } as unknown as Block;
    const ask = approvalAsk(block, "Asistan", voiceLang("tr-TR"), decide);
    expect(ask.text).toContain("Run strings on the app");
    expect(ask.answer("bilmem")).toBe("Evet ya da hayır der misin?");
    expect(ask.answer("hayır")).toBeNull();
    expect(decide).toHaveBeenCalledWith("deny");
  });
});

describe("recommended choice", () => {
  const question = {
    id: "q",
    prompt: "Which one?",
    multiSelect: false,
    allowCustom: false,
    options: [
      { id: "a", label: "Postgres", recommended: true },
      { id: "b", label: "SQLite" },
    ],
  };
  it("reads the mark and takes 'önerdiğini' as that choice", () => {
    expect(questionText(question, 0, 1, "Ajan", "tr")).toContain("1: Postgres (önerilen)");
    expect(matchAnswer(question, "Önerdiğin olsun")).toEqual({ ids: ["a"] });
    expect(matchAnswer(question, "tamam senin önerini yap")).toEqual({ ids: ["a"] });
    expect(matchAnswer(question, "go with your recommendation")).toEqual({ ids: ["a"] });
    expect(matchAnswer({ ...question, options: question.options.map((o) => ({ ...o, recommended: false })) }, "önerdiğin")).toBeNull();
  });
});

