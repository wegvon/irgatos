import { pathKey } from "../../../shared/lib/paths";
import { irgatSessionIds, irgatThatStarted, type Irgat } from "./irgat";
import { hiddenRunIrgat } from "./irgatHabits";
import { mainIrgatId } from "./mainIrgat";

/** Something another chat did or waits on: its chat, Irgat and folder. */
export type ScopedItem = {
  sessionId: string;
  irgatId?: string;
  cwd?: string;
};

/** Whether `cwd` is `project` or a folder inside it. */
export function insideProject(cwd: string, project: string): boolean {
  const inner = pathKey(cwd);
  const outer = pathKey(project);
  return inner === outer || inner.startsWith(outer === "/" ? "/" : `${outer}/`);
}

/** The Irgat that owns a chat: its own chats, its runs and seats, what it started. */
export function owningIrgatId(sessionId: string): string | undefined {
  return hiddenRunIrgat(sessionId) ?? irgatThatStarted(sessionId)?.id;
}

/**
 * What a specialist Irgat may hear about from other chats (waiting approvals
 * and questions, outside actions): its own chats and runs, and its projects.
 * Undefined for the main assistant, which sees everything.
 */
export function irgatContextScope(
  irgat: Pick<Irgat, "id" | "projects" | "sessionId" | "childSessionIds">,
  mainId: string | undefined = mainIrgatId(),
): ((item: ScopedItem) => boolean) | undefined {
  if (irgat.id === mainId) return undefined;
  const own = new Set(irgatSessionIds(irgat));
  return (item) =>
    own.has(item.sessionId) ||
    (item.irgatId ?? owningIrgatId(item.sessionId)) === irgat.id ||
    (!!item.cwd &&
      irgat.projects.some((project) => insideProject(item.cwd!, project)));
}
