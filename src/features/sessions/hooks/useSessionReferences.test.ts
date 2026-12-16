// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newSession, type Session } from "../model/session";
import type { SessionReferenceCandidate } from "../data/sessionReferenceDirectory";

const store = vi.hoisted(() => ({
  listRecentSessions: vi.fn(),
  getSession: vi.fn(),
}));
vi.mock("../data/sessionStore", () => store);

const directory = vi.hoisted(() => ({ referenceCandidates: vi.fn() }));
vi.mock("../data/sessionReferenceDirectory", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../data/sessionReferenceDirectory")>();
  directory.referenceCandidates.mockImplementation(actual.referenceCandidates);
  return { ...actual, referenceCandidates: directory.referenceCandidates };
});

import { publishLiveSessions } from "../data/sessionReferenceDirectory";
import { useSessionReferenceCandidates } from "./useSessionReferences";

let root: Root;
let container: HTMLDivElement;
let seen: SessionReferenceCandidate[][];

function Probe({ open }: { open: boolean }) {
  seen.push(useSessionReferenceCandidates(open, "current").candidates);
  return null;
}

function chat(id: string): Session {
  return {
    ...newSession("claude", "/Users/me/app"),
    id,
    title: id,
    blocks: [{ id: "u1", role: "user", text: "Hi", sentAt: 10 }],
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  store.listRecentSessions.mockReset().mockResolvedValue([]);
  store.getSession.mockReset().mockResolvedValue(null);
  directory.referenceCandidates.mockClear();
  publishLiveSessions([]);
  seen = [];
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("does no work for a closed picker while chats stream", async () => {
  await act(async () => root.render(createElement(Probe, { open: false })));
  const renders = seen.length;
  await act(async () =>
    publishLiveSessions([chat("aaaaaaaa-0000-4000-8000-000000000000")]),
  );
  await act(async () =>
    publishLiveSessions([chat("bbbbbbbb-0000-4000-8000-000000000000")]),
  );
  expect(seen.length).toBe(renders);
  expect(directory.referenceCandidates).not.toHaveBeenCalled();
  expect(seen.at(-1)).toEqual([]);

  // Re-rendering for another reason keeps the same empty list.
  await act(async () => root.render(createElement(Probe, { open: false })));
  expect(seen.at(-1)).toBe(seen[0]);
});

it("lists open chats and follows them while open", async () => {
  publishLiveSessions([chat("aaaaaaaa-0000-4000-8000-000000000000")]);
  await act(async () => root.render(createElement(Probe, { open: true })));
  expect(seen.at(-1)?.map((candidate) => candidate.title)).toEqual([
    "aaaaaaaa-0000-4000-8000-000000000000",
  ]);
  await act(async () =>
    publishLiveSessions([chat("bbbbbbbb-0000-4000-8000-000000000000")]),
  );
  expect(seen.at(-1)?.map((candidate) => candidate.title)).toEqual([
    "bbbbbbbb-0000-4000-8000-000000000000",
  ]);
});
