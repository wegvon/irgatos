// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IrgatFiles } from "./irgatFiles";
import { createIrgat, saveIrgatAbilities, saveIrgatName } from "./irgat";
import {
  createIrgatGroup,
  loadIrgatGroupMessages,
  updateIrgatGroup,
} from "./irgatGroups";
import { IrgatGroupRunner, type IrgatGroupHost } from "./irgatGroupRunner";
import {
  irgatPass,
  memberFit,
  routeGroupMessage,
  speaksToEveryone,
} from "./irgatGroupRouting";

const members = [
  { id: "a", name: "Muhasebe", abilities: ["faturaları ve ödemeleri takip eder", "Stripe raporları"] },
  { id: "b", name: "Nöbetçi", abilities: ["sunucu sağlığını izler", "SSL sertifika bitişleri"] },
  { id: "c", name: "Penduses", projects: ["/Users/t/Documents/GitHub/penduses"] },
];

describe("routing a room message", () => {
  it("sends it to the member whose abilities fit, across Turkish suffixes", () => {
    expect(routeGroupMessage("Bu ayın faturalarını kontrol eder misin?", members)).toEqual({
      speakers: ["a"],
      everyone: false,
      reason: "Best fit: Muhasebe.",
    });
    expect(routeGroupMessage("sunucular ayakta mı, sertifikalar ne durumda", members).speakers).toEqual(["b"]);
    expect(routeGroupMessage("penduses'te PR açık mı?", members).speakers).toEqual(["c"]);
  });

  it("asks everyone, with passing allowed, when the message is for all or fits nobody", () => {
    expect(speaksToEveryone("Siz ne düşünüyorsunuz?")).toBe(true);
    expect(speaksToEveryone("What do you all think?")).toBe(true);
    expect(routeGroupMessage("Hepiniz bakın: faturalar", members)).toMatchObject({
      speakers: ["a", "b", "c"],
      everyone: true,
    });
    expect(routeGroupMessage("Günaydın", members)).toMatchObject({
      speakers: ["a", "b", "c"],
      everyone: true,
    });
  });

  it("lets two members who tie at the top both reply, in room order", () => {
    const tie = [
      { id: "x", name: "X", abilities: ["deploy"] },
      { id: "y", name: "Y", abilities: ["deploy"] },
      { id: "z", name: "Z", abilities: ["design"] },
    ];
    expect(routeGroupMessage("deploy edelim", tie).speakers).toEqual(["x", "y"]);
  });

  it("ignores short and common words", () => {
    expect(memberFit("bir de bak", { id: "q", name: "Q", abilities: ["bir de bak"] })).toBe(0);
  });

  it("reads a pass", () => {
    expect(irgatPass("<pass>Not my field.</pass>")).toBe("Not my field.");
    expect(irgatPass("  <pass></pass> ")).toBe("Nothing to add.");
    expect(irgatPass("I think <pass>x</pass>")).toBeUndefined();
  });
});

let stored: Map<string, string>;
beforeEach(() => {
  stored = new Map([["irgat:irgat-roster", "[]"]]);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());

function setup(names: string[], abilities: string[][], script: (name: string, prompt: string) => string) {
  const irgats = names.map((name, i) => {
    const irgat = createIrgat();
    saveIrgatName(irgat.id, name);
    saveIrgatAbilities(irgat.id, abilities[i]);
    return irgat;
  });
  const byId = new Map(irgats.map((irgat, i) => [irgat.id, names[i]]));
  const seats = new Map<string, string>();
  const replies = new Map<string, string>();
  const turns: { name: string; prompt: string }[] = [];
  let next = 0;
  const host: IrgatGroupHost = {
    openSeat: async (irgatId) => {
      const seatId = `seat-${++next}`;
      seats.set(seatId, irgatId);
      return { seatId, harness: "claude", model: "m" };
    },
    files: async (irgatId): Promise<IrgatFiles> => ({
      id: irgatId,
      dir: `/a/${irgatId}`,
      soul: "",
      soulHash: "s",
      memory: "",
      memoryHash: "m",
      memoryPath: `/a/${irgatId}/MEMORY.md`,
      topics: [],
    }),
    run: async (seatId, prompt) => {
      const name = byId.get(seats.get(seatId)!)!;
      turns.push({ name, prompt });
      const text = script(name, prompt);
      replies.set(seatId, text);
      return { status: "completed", text };
    },
    reply: (seatId) => replies.get(seatId) ?? "",
    stop: async () => {},
    close: async () => {},
  };
  const group = createIrgatGroup(irgats.map((irgat) => irgat.id));
  return { group, host, turns };
}

describe("a best-fit room", () => {
  it("is the default for new rooms and lets only the fitting member reply", async () => {
    const { group, host, turns } = setup(
      ["Muhasebe", "Nöbetçi"],
      [["faturaları takip eder"], ["sunucu sağlığını izler"]],
      (name) => `${name} here`,
    );
    expect(group.mode).toBe("auto");
    const runner = new IrgatGroupRunner(() => host);
    runner.send(group.id, "Faturalar ödendi mi?", [], []);
    await runner.idle(group.id);
    expect(turns.map((t) => t.name)).toEqual(["Muhasebe"]);
    expect(turns[0].prompt).not.toContain("<pass>");
    const [user] = loadIrgatGroupMessages(group.id);
    expect(user.route).toBe("Best fit: Muhasebe.");
  });

  it("lets members pass when asked together, but never leaves the user with silence", async () => {
    const { group, host, turns } = setup(
      ["A", "B", "C"],
      [["one"], ["two"], ["three"]],
      (name, prompt) => (prompt.includes("<pass>") ? `<pass>${name} has nothing</pass>` : `${name} answers`),
    );
    const runner = new IrgatGroupRunner(() => host);
    runner.send(group.id, "Hepiniz ne düşünüyorsunuz?", [], []);
    await runner.idle(group.id);
    expect(turns.map((t) => t.name)).toEqual(["A", "B", "C"]);
    // A and B could pass; C is last with nobody answered, so it must answer.
    expect(turns[2].prompt).not.toContain("<pass>");
    const messages = loadIrgatGroupMessages(group.id);
    expect(messages.map((m) => m.passed ?? m.text)).toEqual([
      "Hepiniz ne düşünüyorsunuz?",
      "A has nothing",
      "B has nothing",
      "C answers",
    ]);
  });

  it("keeps a passed member's note out of the others' transcript", async () => {
    const { group, host, turns } = setup(
      ["A", "B"],
      [["x"], ["y"]],
      (name) => (name === "A" ? "<pass>Not mine</pass>" : "B answers"),
    );
    updateIrgatGroup(group.id, (g) => ({ ...g, mode: "round" }));
    const runner = new IrgatGroupRunner(() => host);
    runner.send(group.id, "Thoughts?", [], [...group.memberIds]);
    await runner.idle(group.id);
    expect(turns[0].prompt).toContain("<pass>");
    expect(turns[1].prompt).not.toContain("Not mine");
  });
});

describe("routing by SOUL.md role and name", () => {
  it("knows who is who from the role line and the member's name", () => {
    const members = [
      { id: "asst", name: "Asistan", role: "Takvim, e-posta ve hatırlatmalar." },
      { id: "infra", name: "Infra", role: "Sunucular, disk ve Docker konteynerleri." },
      { id: "hop", name: "Server Hop", role: "SSH ile sunuculara bağlanır." },
    ];
    expect(routeGroupMessage("Docker konteynerleri neden durdu?", members).speakers).toEqual([
      "infra",
    ]);
    expect(routeGroupMessage("Infra, bir bakar mısın?", members).speakers).toEqual(["infra"]);
    expect(routeGroupMessage("yarınki takvim", members).speakers).toEqual(["asst"]);
  });
});
