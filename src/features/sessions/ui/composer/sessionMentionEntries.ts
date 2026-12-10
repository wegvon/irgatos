import type { RankedFile } from "../../../files/model/fileIndex";
import { sessionDisplayTitle } from "../../model/session";
import {
  rankReferenceCandidates,
  SESSION_MENTION_PREFIX,
  SESSION_PATH_PREFIX,
  sessionReferenceLabel,
} from "../../model/sessionReferences";

export const SESSION_PICKER_PATH = `${SESSION_PATH_PREFIX}*`;

/** `@` offers the session picker, plus chats whose title contains the query. */
export function sessionMentionEntries(
  candidates: Parameters<typeof rankReferenceCandidates>[0],
  query: string,
): RankedFile[] {
  const needle = query.trim().toLowerCase();
  const entries: RankedFile[] = [];
  if (SESSION_MENTION_PREFIX.startsWith(needle)) {
    entries.push({
      name: "Reference another session…",
      path: SESSION_PICKER_PATH,
      relative: SESSION_MENTION_PREFIX,
      score: 0,
      positions: [],
    });
  }
  if (needle.length < 3) return entries;
  for (const { candidate, positions } of rankReferenceCandidates(
    candidates,
    needle,
  )) {
    const title = sessionDisplayTitle(candidate.title, candidate.harness);
    if (!title.toLowerCase().includes(needle)) continue;
    const label = sessionReferenceLabel(candidate);
    if (!label) continue;
    entries.push({
      name: title,
      path: `${SESSION_PATH_PREFIX}${candidate.id}`,
      relative: label,
      score: 0,
      positions,
    });
    if (entries.length >= 4) break;
  }
  return entries;
}
