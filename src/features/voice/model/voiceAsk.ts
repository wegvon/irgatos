import type { Block } from "../../sessions/model/session";
import {
  buildQuestionReply,
  type UserQuestion,
  type UserQuestionPrompt,
  type UserQuestionReply,
} from "../../sessions/model/userQuestion";

/**
 * Something the agent waits on the user for, put to them out loud in voice
 * mode: a question card or a step that needs their approval. Voice mode reads
 * `text`, listens, and hands what it heard to `answer`, which settles it or
 * returns a line to say before listening again.
 */
export type VoiceAsk = {
  /** Changes when there is something new to ask. */
  id: string;
  text: string;
  answer: (spoken: string) => string | null;
};

type Lang = "tr" | "en";

export function voiceLang(locale: string): Lang {
  return locale.toLowerCase().startsWith("tr") ? "tr" : "en";
}

function normalize(text: string): string {
  return text
    .toLocaleLowerCase("tr")
    .replace(/[.,!?;:"'’]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function short(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const ORDINALS: Record<string, number> = {
  bir: 1, birinci: 1, ilk: 1, ilki: 1, one: 1, first: 1,
  iki: 2, ikinci: 2, ikincisi: 2, two: 2, second: 2,
  üç: 3, üçüncü: 3, üçüncüsü: 3, three: 3, third: 3,
  dört: 4, dördüncü: 4, dördüncüsü: 4, four: 4, fourth: 4,
};

function optionNumber(wanted: string): number {
  if (/^\d+$/.test(wanted)) return Number(wanted) - 1;
  // "ikincisi", "birinci olsun"; a longer sentence's "bir" is just "a".
  const spoken = wanted.split(" ");
  if (spoken.length > 2) return -1;
  for (const word of spoken) {
    const number = ORDINALS[word];
    if (number && (word !== "bir" || spoken.length === 1)) return number - 1;
  }
  return -1;
}

/** Reads one question with its choices. */
export function questionText(
  question: UserQuestion,
  index: number,
  total: number,
  agent: string,
  lang: Lang,
): string {
  const options = question.options.map(
    (option, i) =>
      `${i + 1}: ${option.label}${option.recommended ? (lang === "tr" ? " (önerilen)" : " (recommended)") : ""}`,
  );
  if (lang === "tr")
    return [
      total > 1 ? `${agent} ${total} soru soruyor. ${index + 1}. soru:` : `${agent} soruyor:`,
      short(question.prompt, 300),
      options.length ? `Seçenekler: ${options.join(". ")}.` : "",
      question.multiSelect ? "Birden fazlasını söyleyebilirsin." : "",
      question.allowCustom && options.length ? "İstersen kendi cevabını da söyleyebilirsin." : "",
    ]
      .filter(Boolean)
      .join(" ");
  return [
    total > 1 ? `${agent} has ${total} questions. Question ${index + 1}:` : `${agent} asks:`,
    short(question.prompt, 300),
    options.length ? `Choices: ${options.join(". ")}.` : "",
    question.multiSelect ? "You can pick more than one." : "",
    question.allowCustom && options.length ? "Or say your own answer." : "",
  ]
    .filter(Boolean)
    .join(" ");
}

const SKIP = /^(geç|atla|boş ver|bilmiyorum|skip|pass)$/u;

/** "Önerdiğini yap", "senin önerin", "go with your recommendation". */
const RECOMMENDED =
  /^(?:(?:tamam|peki|olur|evet|ok(?:ay)?)\s+)?(?:sen(?:in)?\s+)?(?:önerdiğin(?:i|le)?|önerin(?:i|le)?|önerilen(?:i|le)?|tavsiye\s+ettiğin(?:i|le)?|tavsiyen(?:i|le)?|(?:go\s+with\s+)?(?:your\s+(?:recommendation|pick)|(?:the\s+)?recommended(?:\s+one)?))(?:\s+(?:olsun|yap|seç|seçelim|gidelim|ile\s+devam|devam|one|please))*$/u;

/** The option the agent recommended, when it marked exactly one. */
export function recommendedOption(question: UserQuestion) {
  const marked = question.options.filter((option) => option.recommended);
  return marked.length === 1 ? marked[0] : undefined;
}

/**
 * One question's spoken answer as the card's selection: by choice number or
 * label, or as the user's own words where the question allows them. Null when
 * it matched nothing usable, so the question is asked again.
 */
export function matchAnswer(
  question: UserQuestion,
  spoken: string,
): { ids: string[]; custom?: string } | "skip" | null {
  const answer = normalize(spoken);
  if (!answer) return null;
  if (SKIP.test(answer)) return "skip";
  if (RECOMMENDED.test(answer)) {
    const option = recommendedOption(question);
    if (option) return { ids: [option.id] };
  }
  const parts = question.multiSelect
    ? answer.split(/ (?:ve|and|ile) /u).filter(Boolean)
    : [answer];
  const ids: string[] = [];
  for (const part of parts) {
    const number = optionNumber(part);
    const option =
      question.options[number] ??
      question.options.find((option) => normalize(option.label) === part) ??
      question.options.find((option) => {
        const label = normalize(option.label);
        return label.length > 2 && (part.includes(label) || label.includes(part));
      });
    if (option) {
      if (!ids.includes(option.id)) ids.push(option.id);
    } else if (question.allowCustom || !question.options.length) {
      return { ids: [], custom: spoken.trim() };
    } else return null;
  }
  return { ids: question.multiSelect ? ids : ids.slice(0, 1) };
}

export function questionAsk(
  prompt: UserQuestionPrompt,
  agent: string,
  lang: Lang,
  collected: Map<string, { ids: string[]; custom?: string } | "skip">,
  reply: (reply: UserQuestionReply) => void,
): VoiceAsk | null {
  const index = prompt.questions.findIndex((question) => !collected.has(question.id));
  const question = prompt.questions[index];
  if (!question) return null;
  return {
    id: `question:${prompt.requestId}:${question.id}`,
    text: questionText(question, index, prompt.questions.length, agent, lang),
    answer: (spoken) => {
      const match = matchAnswer(question, spoken);
      if (!match)
        return lang === "tr"
          ? `Bunu seçeneklerle eşleştiremedim. Seçeneğin numarasını ya da adını söyler misin?`
          : "I could not match that to a choice. Say its number or name?";
      collected.set(question.id, match);
      if (collected.size < prompt.questions.length) return null;
      const answers: Record<string, string[]> = {};
      const custom: Record<string, string> = {};
      for (const [id, value] of collected) {
        if (value === "skip") continue;
        if (value.ids.length) answers[id] = value.ids;
        if (value.custom) custom[id] = value.custom;
      }
      reply(buildQuestionReply(prompt.questions, answers, custom));
      return null;
    },
  };
}

/** Whole words, with Turkish letters counted as letters. */
function words(list: string[]): RegExp {
  return new RegExp(`(?<![\\p{L}])(?:${list.join("|")})(?![\\p{L}])`, "u");
}

const YES = words([
  "evet", "olur", "tamam", "onayla", "onaylıyorum", "izin ver", "ver", "devam",
  "devam et", "yap", "kabul", "kur", "yes", "yeah", "yep", "ok", "okay", "allow",
  "approve", "go ahead", "sure",
]);
const NO = words([
  "hayır", "yok", "olmaz", "reddet", "iptal", "dur", "durdur", "yapma", "verme",
  "kurma", "vazgeç",
  "istemiyorum", "no", "nope", "deny", "stop", "cancel", "don't",
]);

/** A spoken yes or no; null when it was neither or both. */
export function approvalDecision(spoken: string): "allow" | "deny" | null {
  const text = normalize(spoken);
  const no = NO.test(text);
  const yes = YES.test(text.replace(words(["verme", "yapma"]), ""));
  if (yes === no) return null;
  return yes ? "allow" : "deny";
}

export function approvalAsk(
  block: Block,
  agent: string,
  lang: Lang,
  decide: (decision: "allow" | "deny") => void,
): VoiceAsk {
  const what = short(block.tool?.title || block.text || "", 160);
  return {
    id: `approval:${block.approval?.requestId}:${block.id}`,
    // A proposed Irgat's question is already worded to be asked.
    text: block.irgatProposal
      ? `${short(block.text, 400)} ${lang === "tr" ? "Evet ya da hayır de." : "Say yes or no."}`
      : lang === "tr"
        ? `${agent} bir adım için iznini bekliyor: ${what}. İzin vereyim mi? Evet ya da hayır de.`
        : `${agent} is waiting for your permission to: ${what}. Allow it? Say yes or no.`,
    answer: (spoken) => {
      const decision = approvalDecision(spoken);
      if (!decision) return lang === "tr" ? "Evet ya da hayır der misin?" : "Yes or no?";
      decide(decision);
      return null;
    },
  };
}
