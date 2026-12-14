import { useEffect, type Dispatch, type SetStateAction } from "react";
import {
  loadRecents,
  looksLikeProject,
  rememberProject,
  RECENTS_ADDED,
  type RecentProject,
} from "../model/recents";

/** The rail's first recent projects, with the resumed project at the top. */
export const initialRecents = (resumedCwd?: string) =>
  resumedCwd && looksLikeProject(resumedCwd)
    ? rememberProject(resumedCwd)
    : loadRecents();

/** Reloads the rail's recents when `addRailProject` adds one. */
export function useReloadRecentsOnAdd(
  setRecents: Dispatch<SetStateAction<RecentProject[]>>,
) {
  useEffect(() => {
    const reload = () => setRecents(loadRecents());
    window.addEventListener(RECENTS_ADDED, reload);
    return () => window.removeEventListener(RECENTS_ADDED, reload);
  }, [setRecents]);
}
