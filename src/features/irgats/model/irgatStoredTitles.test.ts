import { beforeEach, expect, it } from "vitest";
import {
  clearIrgatStoredTitlesForTest,
  forgetIrgatStoredSession,
  irgatStoredTitleMissing,
  markIrgatStoredLookupTried,
  rememberIrgatStoredSessions,
  rememberIrgatStoredTitle,
  replaceIrgatStoredSessions,
  storedIrgatSessionMeta,
  storedIrgatSessionTitle,
} from "./irgatStoredTitles";

beforeEach(() => clearIrgatStoredTitlesForTest());

it("remembers trimmed titles and skips empty ones", () => {
  rememberIrgatStoredSessions([
    { id: "a", title: "  Release notes ", updatedAt: 5 },
    { id: "b", title: "   " },
  ]);
  expect(storedIrgatSessionMeta("a")).toEqual({ title: "Release notes", updatedAt: 5 });
  expect(storedIrgatSessionTitle("b")).toBeUndefined();
});

it("keeps the last activity time when a rename has none", () => {
  rememberIrgatStoredTitle("a", "Chat 1", 10);
  rememberIrgatStoredTitle("a", "Deploy");
  expect(storedIrgatSessionMeta("a")).toEqual({ title: "Deploy", updatedAt: 10 });
  rememberIrgatStoredTitle("a", "Deploy", 20);
  expect(storedIrgatSessionMeta("a")?.updatedAt).toBe(20);
});

it("merges a snapshot, keeping titles other surfaces found", () => {
  rememberIrgatStoredTitle("old", "Found by the phone");
  const titles = replaceIrgatStoredSessions([
    { id: "c1", title: "Chat 1", updatedAt: 1 },
    { id: "blank", title: " " },
  ]);
  expect([...titles]).toEqual([["c1", "Chat 1"]]);
  expect(storedIrgatSessionTitle("old")).toBe("Found by the phone");
});

it("remembers ids already looked up so polls skip them", () => {
  expect(irgatStoredTitleMissing("c1")).toBe(true);
  markIrgatStoredLookupTried(["c1"]);
  expect(irgatStoredTitleMissing("c1")).toBe(false);
  rememberIrgatStoredTitle("c2", "Deploy");
  expect(irgatStoredTitleMissing("c2")).toBe(false);
  forgetIrgatStoredSession("c1");
  expect(irgatStoredTitleMissing("c1")).toBe(true);
});

it("forgets a deleted chat", () => {
  rememberIrgatStoredTitle("c1", "Chat 1");
  forgetIrgatStoredSession("c1");
  expect(storedIrgatSessionMeta("c1")).toBeUndefined();
});
