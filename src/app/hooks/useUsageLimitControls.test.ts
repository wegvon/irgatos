// @vitest-environment happy-dom
import { act, createElement, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CONTINUE_PROMPT } from "../../features/sessions/model/inFlight";
import { newSession, type Session } from "../../features/sessions/model/session";
import { USAGE_LIMIT_RESUME_GRACE_MS } from "../../features/sessions/model/usageLimit";
import { useUsageLimitControls } from "./useUsageLimitControls";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

let root: Root | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function render(initial: Session[], onSubmit: (...args: unknown[]) => boolean) {
  let current: Session[] = initial;
  function Harness() {
    const [sessions, setSessions] = useState(initial);
    const sessionsRef = useRef(sessions);
    sessionsRef.current = sessions;
    current = sessions;
    useUsageLimitControls({ sessions, sessionsRef, setSessions, onSubmit });
    return null;
  }
  root = createRoot(document.createElement("div"));
  act(() => root!.render(createElement(Harness)));
  return () => current;
}

it("sends a continue turn once the reset window and its grace have passed", () => {
  const now = Date.now();
  const session: Session = {
    ...newSession("claude", "/tmp/project"),
    usageLimit: {
      resumeAtReset: true,
      resetsAt: now - USAGE_LIMIT_RESUME_GRACE_MS - 1,
    },
  };
  const onSubmit = vi.fn(() => true);
  const sessions = render([session], onSubmit);

  act(() => vi.advanceTimersByTime(0));

  expect(onSubmit).toHaveBeenCalledWith(session.id, CONTINUE_PROMPT);
  expect(sessions()[0].usageLimit).toBeUndefined();
});

it("waits while the reset is still ahead", () => {
  const session: Session = {
    ...newSession("claude", "/tmp/project"),
    usageLimit: { resumeAtReset: true, resetsAt: Date.now() + 60 * 60_000 },
  };
  const onSubmit = vi.fn(() => true);
  render([session], onSubmit);

  act(() => vi.advanceTimersByTime(60_000));

  expect(onSubmit).not.toHaveBeenCalled();
});
