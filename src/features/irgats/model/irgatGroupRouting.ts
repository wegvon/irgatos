/**
 * Who answers a room message nobody @mentioned, in "best fit" rooms. No model
 * is asked: the words of the message are matched against each member's
 * abilities, role and project names, so the choice is free, instant and the
 * same every time. A message for everyone ("what do you all think?") or one
 * no member clearly fits goes to every member in order, and each of them may
 * pass when it has nothing to add (see `irgatPass`).
 */

/** A member as routing sees it. */
export type RoutingMember = {
  id: string;
  name: string;
  abilities?: readonly string[];
  /** The first line of its standing instructions, when it has one. */
  role?: string;
  /** Project folders it works on. */
  projects?: readonly string[];
};

export type GroupRoute = {
  /** The members who reply, in room order. */
  speakers: string[];
  /** True when every member is asked and any of them may pass. */
  everyone: boolean;
  /** One line for the room's transcript: why these members. */
  reason: string;
};

/** Words that say the message is for every member. */
const EVERYONE = [
  /\b(herkes|hepiniz|hepinize|hepinizin|hepinizden|her biriniz|siz ne dusunuyorsunuz|ne dersiniz|fikirleriniz)\b/,
  /\b(everyone|everybody|all of you|each of you|you all|y'?all|what do you (all |both )?think)\b/,
];

const STOP = new Set(
  (
    "bir bu su o ve ile icin gibi daha cok cok mu mi mı ne nasil neden nerede hangi " +
    "var yok olan olarak sonra once kadar ama fakat veya ya da de da ki bana beni bize " +
    "seni sana onu ona bunu sunu simdi lutfen bak bakar bakabilir misin yap yapar " +
    "the and for with that this from what when where which who how why your you " +
    "please can could would should about into have has had are was were will just " +
    "work works working make made need needs want wants get got look check"
  ).split(" "),
);

/** Lower case, Turkish letters folded, so "Faturaları" meets "fatura". */
export function foldWords(text: string): string {
  return text
    .toLocaleLowerCase("tr")
    .replace(/ı/g, "i")
    .normalize("NFD")
    .replace(/\p{M}+/gu, "");
}

function words(text: string): string[] {
  return (foldWords(text).match(/[\p{L}\p{N}]+/gu) ?? []).filter(
    (word) => word.length >= 3 && !STOP.has(word),
  );
}

/** Same word, or one is the other with a suffix (Turkish adds them freely). */
function sameStem(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 4 && long.startsWith(short);
}

function baseName(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? path;
}

/** How well one member fits the message: the message words it covers. */
export function memberFit(message: string, member: RoutingMember): number {
  const asked = [...new Set(words(message))];
  if (!asked.length) return 0;
  const own = new Set([
    ...words(member.name),
    ...(member.abilities ?? []).flatMap(words),
    ...words(member.role ?? ""),
    ...(member.projects ?? []).flatMap((path) =>
      words(baseName(path).replace(/[-_.]+/g, " ")),
    ),
  ]);
  let score = 0;
  for (const word of asked)
    for (const mine of own)
      if (sameStem(word, mine)) {
        score++;
        break;
      }
  return score;
}

export function speaksToEveryone(text: string): boolean {
  const folded = foldWords(text);
  return EVERYONE.some((pattern) => pattern.test(folded));
}

/**
 * Picks the members for a message with no @mention. The best fit answers
 * alone when it clearly leads; two that tie at the top both answer; a message
 * for everyone, or one nobody fits, goes round with passing allowed.
 */
export function routeGroupMessage(
  text: string,
  members: readonly RoutingMember[],
): GroupRoute {
  const all = members.map((member) => member.id);
  if (members.length <= 1)
    return { speakers: all, everyone: false, reason: "" };
  if (speaksToEveryone(text))
    return { speakers: all, everyone: true, reason: "Asked everyone." };
  const scored = members
    .map((member, index) => ({ member, index, fit: memberFit(text, member) }))
    .sort((a, b) => b.fit - a.fit || a.index - b.index);
  const [best, second] = scored;
  if (!best || best.fit === 0)
    return {
      speakers: all,
      everyone: true,
      reason: "No one clearly fits, so everyone may answer or pass.",
    };
  if (second && second.fit === best.fit) {
    const top = scored
      .filter((entry) => entry.fit === best.fit)
      .slice(0, 2)
      .sort((a, b) => a.index - b.index);
    return {
      speakers: top.map((entry) => entry.member.id),
      everyone: false,
      reason: `Best fit: ${top.map((entry) => entry.member.name).join(" and ")}.`,
    };
  }
  return {
    speakers: [best.member.id],
    everyone: false,
    reason: `Best fit: ${best.member.name}.`,
  };
}

const PASS = /^\s*<pass>\s*([\s\S]{0,300}?)\s*<\/pass>\s*$/u;

/** The reason when a reply is only a pass: the member stays quiet. */
export function irgatPass(text: string): string | undefined {
  const match = PASS.exec(text);
  if (!match) return undefined;
  return match[1].trim() || "Nothing to add.";
}
