import { expect, test } from "vitest";
import type { Fleet, FleetEntry } from "../../fleet/model/fleet";
import { islandAge, islandSnapshot } from "./island";

function entry(id: string, more: Partial<FleetEntry> = {}): FleetEntry {
  return {
    sessionId: id,
    bucket: "idle",
    title: `Chat ${id}`,
    harness: "claude" as FleetEntry["harness"],
    project: "/p",
    projectLabel: "Storefront",
    worktree: false,
    workCwd: "/p",
    requests: [],
    editedPaths: [],
    artifacts: 0,
    unseen: false,
    turnAt: 0,
    at: 100,
    ...more,
  };
}

function fleet(parts: Partial<Fleet>): Fleet {
  return {
    needsYou: [],
    interrupted: [],
    review: [],
    running: [],
    idle: [],
    needsYouCount: 0,
    total: 0,
    ...parts,
  };
}

test("counts chats that wait, work and newly finished", () => {
  const snapshot = islandSnapshot(
    fleet({
      needsYou: [
        entry("a", {
          requests: [
            { kind: "approval", requestId: 7, label: "Run npm test", detail: "npm test", at: 50 },
            { kind: "approval", requestId: 8, label: "Run npm build" },
          ],
        }),
        entry("snoozed", {
          requests: [{ kind: "approval", requestId: 1, label: "x" }],
          snoozed: { until: null },
        }),
      ],
      running: [entry("w", { activity: "Editing files" })],
      review: [entry("seen"), entry("new", { unseen: true, turnAt: 900 })],
      idle: [entry("read", { unseen: true, turnAt: 300 })],
    }),
    false,
  );
  expect(snapshot).toMatchObject({ focused: false, needsYou: 1, working: 1, finished: 2 });
  expect(snapshot.items.map((item) => `${item.bucket}:${item.sessionId}`)).toEqual([
    "needsYou:a",
    "finished:new",
    "finished:read",
    "working:w",
  ]);
  expect(snapshot.items[0]).toMatchObject({
    at: 50,
    moreRequests: 1,
    request: { kind: "approval", requestId: 7, label: "Run npm test", detail: "npm test" },
  });
  expect(snapshot.items[3].activity).toBe("Editing files");
});

test("a single one-choice question can be answered with one click", () => {
  const question = (questions: number, multiSelect = false) =>
    islandSnapshot(
      fleet({
        needsYou: [
          entry("q", {
            requests: [
              {
                kind: "question",
                requestId: 3,
                prompt: {
                  requestId: 3,
                  questions: Array.from({ length: questions }, (_, index) => ({
                    id: `q${index}`,
                    prompt: "Which price?",
                    multiSelect,
                    allowCustom: true,
                    options: [
                      { id: "two", label: "2 months off" },
                      { id: "other", label: "Another price" },
                    ],
                  })),
                },
              },
            ],
          }),
        ],
      }),
      true,
    ).items[0].request;
  expect(question(1)).toEqual({
    kind: "question",
    requestId: 3,
    prompt: "Which price?",
    quick: {
      questionId: "q0",
      options: [
        { id: "two", label: "2 months off" },
        { id: "other", label: "Another price" },
      ],
    },
  });
  expect(question(2)).not.toHaveProperty("quick");
  expect(question(1, true)).not.toHaveProperty("quick");
});

test("only a few chats travel, the counts stay whole", () => {
  const many = Array.from({ length: 20 }, (_, index) =>
    entry(`n${index}`, { requests: [{ kind: "approval", requestId: index, label: "x" }] }),
  );
  const snapshot = islandSnapshot(fleet({ needsYou: many }), false);
  expect(snapshot.needsYou).toBe(20);
  expect(snapshot.items).toHaveLength(6);
});

test("ages read short", () => {
  const now = 10 * 24 * 3600_000;
  expect(islandAge(now - 20_000, now)).toBe("now");
  expect(islandAge(now - 6 * 60_000, now)).toBe("6 min");
  expect(islandAge(now - 3 * 3600_000, now)).toBe("3 h");
  expect(islandAge(now - 2 * 24 * 3600_000, now)).toBe("2 d");
});
