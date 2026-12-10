import { ADHD_COMMAND } from "../../../adhd/model/adhdMode";
import { PONYTAIL_COMMAND } from "../../../ponytail/model/ponytailMode";
import type { Skill } from "../../../skills/model/skills";
import { BTW_COMMAND, supportsBtwHarness } from "../../model/btw";
import { COMPACT_COMMAND } from "../../model/compact";
import { DRAFT_COMMAND } from "../../model/draftCommand";
import { MCP_COMMAND } from "../../model/mcpCommand";
import { OPERATOR_COMMAND } from "../../model/operatorCommand";
import { ORCHESTRATOR_COMMAND } from "../../model/orchestratorCommand";
import { PLAN_COMMAND } from "../../model/plan";
import type { HarnessId } from "../../model/session";
import { SESSION_FOLDER_COMMAND } from "../../model/sessionFolderCommand";

/** Every `/` command the composer offers, built-ins first, then skills. */
export function composerSlashItems({
  harness,
  skills,
  remote,
  remotePlan,
  hideTopBar,
  canDraft,
}: {
  harness: HarnessId;
  skills: Skill[];
  remote: boolean;
  remotePlan: boolean;
  hideTopBar: boolean;
  canDraft: boolean;
}): Skill[] {
  return remote
    ? [...(remotePlan ? [PLAN_COMMAND] : []), COMPACT_COMMAND]
    : [
        SESSION_FOLDER_COMMAND,
        MCP_COMMAND,
        OPERATOR_COMMAND,
        ...(hideTopBar ? [] : [ORCHESTRATOR_COMMAND]),
        PLAN_COMMAND,
        ...(canDraft ? [DRAFT_COMMAND] : []),
        COMPACT_COMMAND,
        ...(supportsBtwHarness(harness) ? [BTW_COMMAND] : []),
        ADHD_COMMAND,
        PONYTAIL_COMMAND,
        ...skills.filter(
          (skill) =>
            ![
              OPERATOR_COMMAND.name,
              "irgat",
              ADHD_COMMAND.name,
              PONYTAIL_COMMAND.name,
            ].includes(skill.name) &&
            (skill.kind === "native" ||
              (skill.name !== PLAN_COMMAND.name &&
                skill.name !== COMPACT_COMMAND.name &&
                skill.name !== SESSION_FOLDER_COMMAND.name &&
                skill.name !== MCP_COMMAND.name &&
                skill.name !== ORCHESTRATOR_COMMAND.name &&
                skill.name !== DRAFT_COMMAND.name &&
                skill.name !== BTW_COMMAND.name)),
        ),
      ];
}
