// @vitest-environment happy-dom
import { expect, it } from "vitest";
import type { ControlOutcome } from "../../features/orchestration/model/orchestration";
import { newSession, type Block, type Session } from "../../features/sessions/model/session";
import { delegatedThreadSettledQuietly } from "./surfaceBridgeController";

const done: ControlOutcome = { status: "completed", text: "Done." };
const sender = { id: "asistan", name: "Asistan", color: "#fff" };

/** A `From Asistan` thread whose one delegated turn ended. */
function thread(patch: Partial<Session> = {}, extra: Block[] = []): Session {
  return {
    ...newSession("claude", "/irgat"),
    title: "From Asistan",
    blocks: [
      { id: "u1", role: "user", text: "Check the backups", fromIrgat: sender },
      { id: "a1", role: "assistant", text: "Backups are fine." },
      ...extra,
    ],
    ...patch,
  };
}

it("archives a thread whose delegated turn finished with nothing for the user", () => {
  expect(delegatedThreadSettledQuietly(thread(), done)).toBe(true);
  // A user draft left unsent does not count as the user talking there.
  expect(
    delegatedThreadSettledQuietly(
      thread({}, [{ id: "d", role: "user", text: "maybe", draft: true }]),
      done,
    ),
  ).toBe(true);
});

it("keeps a thread that failed, is gone, or is still running", () => {
  expect(delegatedThreadSettledQuietly(thread(), { status: "failed", text: "" })).toBe(false);
  expect(delegatedThreadSettledQuietly(thread(), { status: "cancelled", text: "" })).toBe(false);
  expect(delegatedThreadSettledQuietly(undefined, done)).toBe(false);
  expect(delegatedThreadSettledQuietly(thread({ busy: true }), done)).toBe(false);
  expect(
    delegatedThreadSettledQuietly(
      thread({ queuedMessages: [{ id: "q", text: "next", attachments: [] }] as never }),
      done,
    ),
  ).toBe(false);
});

it("keeps a thread a person wrote in", () => {
  expect(
    delegatedThreadSettledQuietly(
      thread({}, [{ id: "u2", role: "user", text: "Also check logs" }]),
      done,
    ),
  ).toBe(false);
});

it("keeps a thread that waits on the user", () => {
  const waiting: Block[][] = [
    [{ id: "ap", role: "approval", text: "rm -rf build", approval: { requestId: 1 } } as Block],
    [
      {
        id: "pa",
        role: "approval",
        text: "Allow /code/app",
        irgatProjectAccess: { irgatId: "i", project: "/code/app" },
        approval: { requestId: 2 },
      } as Block,
    ],
    [
      {
        id: "pr",
        role: "approval",
        text: "Set up Muhasebe",
        irgatProposal: { name: "Muhasebe" } as never,
        approval: { requestId: 3 },
      } as Block,
    ],
    [
      {
        id: "sr",
        role: "assistant",
        text: "",
        secretRequest: { name: "KEY", state: "pending" } as never,
      } as Block,
    ],
    [
      {
        id: "sa",
        role: "assistant",
        text: "",
        secretApproval: { name: "KEY", state: "pending" } as never,
      } as Block,
    ],
  ];
  for (const extra of waiting)
    expect(delegatedThreadSettledQuietly(thread({}, extra), done)).toBe(false);
  expect(
    delegatedThreadSettledQuietly(
      thread({ pendingQuestion: { questions: [{ prompt: "Which?" }] } as never }),
      done,
    ),
  ).toBe(false);
  expect(
    delegatedThreadSettledQuietly(thread({ usageLimit: { resetsAt: 1 } as never }), done),
  ).toBe(false);
});
