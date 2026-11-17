// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  listReviewNotes,
  projectReviewScope,
  resetReviewStoreCache,
} from "../../redline/model/reviewStore";
import { addRedlineNotes } from "./agentApp";

const scope = projectReviewScope("/work/shop");

beforeEach(() => {
  localStorage.clear();
  resetReviewStoreCache();
});

afterEach(() => {
  localStorage.clear();
  resetReviewStoreCache();
});

describe("redline.add", () => {
  it("queues notes on the document, severity first, never sent", () => {
    const added = addRedlineNotes(scope, {
      target: "Plan “Webhooks”",
      notes: [
        { kind: "change", severity: "Blocker", quote: "retry forever", note: "Cap retries." },
        { kind: "question", quote: "whole plan", note: "Who owns the queue?" },
        { note: "Nice to know." },
      ],
    });
    expect(added).toBe(3);
    const notes = listReviewNotes(scope);
    expect(notes.map((note) => note.kind)).toEqual(["change", "question", "comment"]);
    expect(notes[0]).toMatchObject({
      source: "document",
      targetPath: "Plan “Webhooks”",
      selection: "retry forever",
      note: "[Blocker] Cap retries.",
      status: "open",
    });
    expect(notes[1].selection).toBe("");
  });

  it("refuses malformed notes before adding any", () => {
    expect(() => addRedlineNotes(scope, { target: "Plan “X”", notes: [] })).toThrow(/1 to 20/);
    expect(() =>
      addRedlineNotes(scope, {
        target: "Plan “X”",
        notes: [{ note: "ok" }, { kind: "fix", note: "bad" }],
      }),
    ).toThrow(/kind/);
    expect(() =>
      addRedlineNotes(scope, { target: "Plan “X”", notes: [{ severity: "High", note: "x" }] }),
    ).toThrow(/severity/);
    expect(() =>
      addRedlineNotes(scope, { target: "Plan “X”", notes: [{ note: "x", line: 3 }] }),
    ).toThrow(/Unknown/);
    expect(listReviewNotes(scope)).toEqual([]);
  });
});
