// @vitest-environment happy-dom
import { act, createElement, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  newDefaultSession,
  type Session,
} from "../../features/sessions/model/session";
import { useSessionCardDismissals } from "./useSessionCardDismissals";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

let root: Root | undefined;

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

function render(initial: Session[]) {
  let current = initial;
  let actions!: ReturnType<typeof useSessionCardDismissals>;
  function Harness() {
    const [sessions, setSessions] = useState(initial);
    const sessionsRef = useRef(sessions);
    sessionsRef.current = sessions;
    current = sessions;
    actions = useSessionCardDismissals({ sessionsRef, setSessions });
    return null;
  }
  root = createRoot(document.createElement("div"));
  act(() => root!.render(createElement(Harness)));
  return { actions: () => actions, sessions: () => current };
}

it("clears only the dismissed chat's card", () => {
  const card = { title: "Note", body: "text" } as Session["noteCard"];
  const a = { ...newDefaultSession("/p"), noteCard: card };
  const b = { ...newDefaultSession("/p"), noteCard: card };
  const view = render([a, b]);
  act(() => view.actions().onNoteCardDismiss(a.id));
  expect(view.sessions()[0].noteCard).toBeUndefined();
  expect(view.sessions()[1].noteCard).toBe(card);
});

it("leaves sessions untouched when the linked-item card does not change", () => {
  const session = newDefaultSession("/p");
  const view = render([session]);
  const before = view.sessions();
  act(() => view.actions().onLinkedWorkItemUpdateCardDismiss(session.id));
  expect(view.sessions()).toBe(before);
});
