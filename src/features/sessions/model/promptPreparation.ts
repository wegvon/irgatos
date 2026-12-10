import { applyFileMentionsToTurn } from "../../files/model/fileMentions";
import { applyNotesToTurn } from "../../notes";
import {
  applySkillsToTurn,
  warmNativeSkills,
  isNativeCommandPrompt,
  type SkillCatalogContext,
} from "../../skills/model/skills";
import { nativeCommandPrompt } from "../../../integrations/harness/core/nativeCommands";
import { applySessionReferencesToTurn } from "../data/sessionReferenceDirectory";
import { applyCooperativeBridgeToTurn } from "./sessionMessageRouter";
import { INTERACTIVE_QUESTION_RULES } from "./interactiveQuestion";
import { applyAppWindowToTurn } from "./appWindows";
import { isSilentAutoReview } from "../../code-pipeline/model/silentAutoReview";

export async function preparePrompt(
  text: string,
  context: SkillCatalogContext,
): Promise<string> {
  // A headless Auto Review prompt is built around a diff, not typed: its `@@`
  // hunks, `@param` and `/paths` are not mentions, and resolving them indexed
  // the whole project on the UI thread once per review round.
  if (context.sessionId && isSilentAutoReview(context.sessionId))
    return applyCooperativeBridgeToTurn(
      text + INTERACTIVE_QUESTION_RULES,
      context.sessionId,
    );
  warmNativeSkills(context);
  if (isNativeCommandPrompt(text, context.harness))
    return nativeCommandPrompt(context.harness, text);
  const withFiles = await applyFileMentionsToTurn(text, context.cwd);
  const withNotes = await applyNotesToTurn(withFiles);
  const withSkills = await applySkillsToTurn(withNotes, context);
  const withReferences = await applySessionReferencesToTurn(
    text,
    withSkills,
    context,
  );
  const withWindow = await applyAppWindowToTurn(text, context.sessionId);
  return applyCooperativeBridgeToTurn(
    withReferences + withWindow.slice(text.length) + INTERACTIVE_QUESTION_RULES,
    context.sessionId,
  );
}
