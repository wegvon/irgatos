import { projectKey, projectName } from "../../../shared/lib/paths";
import {
  loadTabGroupColors,
  loadTabGroupCustomColors,
  loadTabGroupMascots,
  resolveTabGroupColor,
  resolveTabGroupMascot,
} from "../../workspace/model/tabGroups";

/** A project's mascot and color as the Mac's sidebar draws them. */
export type WebProjectLook = { mascot?: string; color: string };

/**
 * The look the user gave each project on the Mac, or the one its name picks
 * when none was chosen, so the phone tells projects apart the same way.
 */
export function projectLook(path: string): WebProjectLook {
  const key = projectKey(path);
  const seed = projectName(path);
  const mascot = resolveTabGroupMascot(key, loadTabGroupMascots());
  return {
    ...(mascot ? { mascot } : {}),
    color: resolveTabGroupColor(
      key,
      loadTabGroupColors(),
      loadTabGroupCustomColors(),
      seed,
    ),
  };
}
