import { describe, expect, it } from "vitest";
import type { Skill } from "../../../skills/model/skills";
import { COMPACT_COMMAND } from "../../model/compact";
import { PLAN_COMMAND } from "../../model/plan";
import {
  SESSION_PICKER_PATH,
  sessionMentionEntries,
} from "./sessionMentionEntries";
import { composerSlashItems } from "./slashItems";

describe("sessionMentionEntries", () => {
  it("offers the session picker while the query fits its prefix", () => {
    expect(sessionMentionEntries([], "")[0]?.path).toBe(SESSION_PICKER_PATH);
    expect(sessionMentionEntries([], "ses")[0]?.path).toBe(SESSION_PICKER_PATH);
    expect(sessionMentionEntries([], "readme")).toEqual([]);
  });
});

describe("composerSlashItems", () => {
  const base = {
    harness: "claude" as const,
    remote: false,
    remotePlan: false,
    hideTopBar: false,
    canDraft: false,
  };

  it("gives remote sessions only plan (when supported) and compact", () => {
    expect(
      composerSlashItems({
        ...base,
        skills: [],
        remote: true,
        remotePlan: true,
      }),
    ).toEqual([PLAN_COMMAND, COMPACT_COMMAND]);
    expect(composerSlashItems({ ...base, skills: [], remote: true })).toEqual([
      COMPACT_COMMAND,
    ]);
  });

  it("drops skills that shadow a built-in unless they are native", () => {
    const shadow = { ...PLAN_COMMAND, kind: "skill" } as unknown as Skill;
    const native = { ...PLAN_COMMAND, kind: "native" } as unknown as Skill;
    const items = composerSlashItems({ ...base, skills: [shadow, native] });
    expect(items).not.toContain(shadow);
    expect(items).toContain(native);
  });
});
