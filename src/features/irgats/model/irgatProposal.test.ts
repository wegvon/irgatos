// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { newSession } from "../../sessions/model/session";
import { createIrgat, findIrgat, irgatLook, listIrgats, saveIrgatSessionId } from "./irgat";
import {
  approveIrgatProposal,
  irgatProposalBlock,
  irgatProposalOutcome,
  parseIrgatProposal,
} from "./irgatProposal";

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
});

const proposal = {
  name: "Muhasebeci",
  abilities: ["faturaları kontrol et"],
  instructions: "You keep the books.",
  projects: ["/code/books"],
};

it("checks what is proposed before anything is asked", () => {
  const registered = [{ path: "/code/books", name: "books" }];
  expect(
    parseIrgatProposal(
      { name: "  Muhasebeci ", abilities: ["faturaları kontrol et", ""], instructions: "x", projects: ["books"] },
      registered,
      [],
    ),
  ).toEqual({ ...proposal, instructions: "x" });
  expect(() => parseIrgatProposal({ name: "a", abilities: ["x"], instructions: "y" }, registered, ["A"]))
    .toThrow("already exists");
  expect(() => parseIrgatProposal({ name: "a", abilities: "x", instructions: "y" }, registered, []))
    .toThrow("list of short phrases");
  expect(() => parseIrgatProposal({ name: "a", abilities: ["x"], instructions: " " }, registered, []))
    .toThrow("instructions");
});

it("asks once, in plain words, tied to the user's turn", () => {
  const asistan = createIrgat();
  const session = newSession("codex", "/home/user");
  session.blocks = [{ id: "turn", role: "user", text: "Faturalarımı takip et" }];
  const block = irgatProposalBlock(session, asistan.id, proposal);
  session.blocks.push(block);
  expect(block.role).toBe("approval");
  expect(block.text).toContain("Muhasebeci");
  expect(block.text).toContain("faturaları kontrol et");
  expect(block.text).toContain("Kurayım mı?");
  expect(block.irgatProposal).toMatchObject({ proposerId: asistan.id, userTurnId: "turn" });
  expect(irgatProposalBlock(session, asistan.id, { ...proposal, name: "muhasebeci" })).toBe(block);
});

it("creates the Irgat only for the proposer's own undecided request", () => {
  const asistan = createIrgat();
  const session = newSession("codex", "/home/user");
  const block = irgatProposalBlock(session, asistan.id, proposal);
  // The proposer's chat is not this session yet.
  expect(approveIrgatProposal(session, block)).toBeUndefined();
  saveIrgatSessionId(asistan.id, session.id);
  expect(
    approveIrgatProposal(session, { ...block, approval: { ...block.approval!, decided: "deny" } }),
  ).toBeUndefined();
  const created = approveIrgatProposal(session, block)!;
  expect(created).toBeDefined();
  expect(irgatLook(findIrgat(created.id)!).name).toBe("Muhasebeci");
  expect(findIrgat(created.id)).toMatchObject({
    abilities: ["faturaları kontrol et"],
    instructions: "You keep the books.",
    projects: ["/code/books"],
  });
  // A second yes does not make a second one with the same name.
  expect(approveIrgatProposal(session, block)).toBeUndefined();
  expect(listIrgats().filter((irgat) => irgat.name === "Muhasebeci")).toHaveLength(1);
});

it("tells the proposer what to do next either way", () => {
  expect(irgatProposalOutcome(proposal, true)).toContain("irgats.send");
  expect(irgatProposalOutcome(proposal, false)).toContain("did not approve");
});
