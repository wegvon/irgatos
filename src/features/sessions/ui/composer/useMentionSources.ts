import { useEffect, useMemo, useState } from "react";
import type { ProjectFile } from "../../../../platform/tauri/fs";
import {
  loadProjectFiles,
  peekProjectFiles,
  subscribeProjectFiles,
} from "../../../files/model/fileIndex";
import { buildMentionIndex } from "../../../files/model/fileMentions";
import {
  loadNotes,
  notesAsProjectFiles,
  peekNotes,
  type Note,
} from "../../../notes";

/** Project files and notes the composer's `@` picker can reference. */
export function useMentionSources({
  localCwd,
  mentionOpen,
  notesEnabled,
}: {
  /** Empty for remote sessions, whose paths must never be read locally. */
  localCwd: string;
  mentionOpen: boolean;
  notesEnabled: boolean;
}) {
  const [files, setFiles] = useState<ProjectFile[]>(
    () => peekProjectFiles(localCwd) ?? [],
  );
  const [notes, setNotes] = useState<Note[]>(() => peekNotes() ?? []);

  useEffect(() => {
    let cancelled = false;
    const apply = (next: ProjectFile[]) => {
      if (!cancelled) setFiles(next);
    };
    const cached = peekProjectFiles(localCwd);
    apply(cached ?? []);
    if (!localCwd) return;
    void loadProjectFiles(localCwd, mentionOpen)
      .then(apply)
      .catch(() => undefined);
    const unsub = subscribeProjectFiles(() => {
      const next = peekProjectFiles(localCwd);
      if (next) apply(next);
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [localCwd, mentionOpen]);

  useEffect(() => {
    if (!mentionOpen || !notesEnabled) return;
    let cancelled = false;
    void loadNotes()
      .then((next) => {
        if (!cancelled) setNotes(next);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [mentionOpen, notesEnabled]);

  const mentionFiles = useMemo(
    () => (notesEnabled ? [...files, ...notesAsProjectFiles(notes)] : files),
    [files, notes, notesEnabled],
  );
  const mentionIndex = useMemo(
    () => buildMentionIndex(mentionFiles),
    [mentionFiles],
  );
  return { files, notes, mentionIndex };
}
