import { beforeEach, expect, it } from "vitest";
import {
  clearIrgatStoredTitlesForTest,
  forgetIrgatStoredSession,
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

it("replaces the whole snapshot and returns id -> title", () => {
  rememberIrgatStoredTitle("old", "Gone");
  const titles = replaceIrgatStoredSessions([{ id: "c1", title: "Chat 1", updatedAt: 1 }]);
  expect([...titles]).toEqual([["c1", "Chat 1"]]);
  expect(storedIrgatSessionTitle("old")).toBeUndefined();
});

it("forgets a deleted chat", () => {
  rememberIrgatStoredTitle("c1", "Chat 1");
  forgetIrgatStoredSession("c1");
  expect(storedIrgatSessionMeta("c1")).toBeUndefined();
});
