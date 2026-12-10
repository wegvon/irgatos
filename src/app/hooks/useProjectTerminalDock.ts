import {
  useCallback,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  addTerminalToDock,
  canOpenDockTerminal,
  closeTerminalInDock,
  createProjectTerminal,
  findProjectTerminal,
  mapProjectTerminal,
  nextDockTerminalTitle,
  patchProjectTerminals,
  reorderDockTerminals,
  selectDockTerminal,
  withDockOpen,
  withDockSide,
  withDockSize,
  type DockSide,
  type ProjectTerminalDock as ProjectTerminal,
  type ViewDock,
} from "../../features/projects/model/projectTerminal";
import {
  confirmCloseTerminal,
  confirmCloseTerminals,
} from "../../features/terminal/model/terminalClose";
import type { TerminalMetaPatch } from "../../features/terminal/model/terminalTab";
import {
  newTerminalFile,
  updateTerminalTab,
  type WorkspaceTab,
} from "../../features/workspace/model/layout";
import { orderByIds } from "../../shared/lib/reorder";

type Options = {
  viewDockRef: RefObject<ViewDock>;
  projectTerminalsRef: RefObject<ProjectTerminal[]>;
  lastDockSideRef: RefObject<DockSide | null>;
  terminalCwd: string;
  setProjectTerminals: Dispatch<SetStateAction<ProjectTerminal[]>>;
  setProjectTerminalFocused: Dispatch<SetStateAction<boolean>>;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  setLastDockSide: Dispatch<SetStateAction<DockSide | null>>;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
};

/** The terminal dock under the current view: open, show, resize, close. */
export function useProjectTerminalDock({
  viewDockRef,
  projectTerminalsRef,
  lastDockSideRef,
  terminalCwd,
  setProjectTerminals,
  setProjectTerminalFocused,
  setComposerFocused,
  setLastDockSide,
  setTabs,
}: Options) {
  const focusProjectTerminal = useCallback(() => {
    setProjectTerminalFocused(true);
    setComposerFocused(false);
  }, [setComposerFocused, setProjectTerminalFocused]);

  const openProjectTerminal = useCallback(
    (cwd: string) => {
      const projectPath = viewDockRef.current.path;
      const workdir = cwd || projectPath;
      if (!canOpenDockTerminal(viewDockRef.current)) return false;
      setProjectTerminals((prev) => {
        const existing = findProjectTerminal(prev, projectPath);
        const file = newTerminalFile(
          workdir,
          existing ? nextDockTerminalTitle(existing, workdir) : undefined,
          projectPath,
        );
        if (!existing) {
          return [
            ...prev,
            createProjectTerminal(
              projectPath,
              file,
              // A chat's dock sits under its conversation and cannot move.
              viewDockRef.current.kind === "chat"
                ? "bottom"
                : (lastDockSideRef.current ?? "bottom"),
            ),
          ];
        }
        return mapProjectTerminal(prev, projectPath, (dock) =>
          addTerminalToDock(dock, file),
        );
      });
      focusProjectTerminal();
      return true;
    },
    [focusProjectTerminal, lastDockSideRef, setProjectTerminals, viewDockRef],
  );

  const onToggleProjectTerminal = useCallback(() => {
    const view = viewDockRef.current;
    if (!canOpenDockTerminal(view)) return;
    const dock = findProjectTerminal(projectTerminalsRef.current, view.path);
    if (!dock) {
      openProjectTerminal(view.kind === "project" ? terminalCwd : view.path);
      return;
    }
    const nextOpen = !dock.open;
    setProjectTerminals((prev) =>
      mapProjectTerminal(prev, view.path, (entry) =>
        withDockOpen(entry, nextOpen),
      ),
    );
    if (nextOpen) focusProjectTerminal();
    else setProjectTerminalFocused(false);
  }, [
    focusProjectTerminal,
    openProjectTerminal,
    projectTerminalsRef,
    setProjectTerminalFocused,
    setProjectTerminals,
    terminalCwd,
    viewDockRef,
  ]);

  const onHideProjectTerminal = useCallback(() => {
    setProjectTerminals((prev) =>
      mapProjectTerminal(prev, viewDockRef.current.path, (dock) =>
        withDockOpen(dock, false),
      ),
    );
    setProjectTerminalFocused(false);
  }, [setProjectTerminalFocused, setProjectTerminals, viewDockRef]);

  const onProjectTerminalSide = useCallback(
    (side: DockSide) => {
      setLastDockSide(side);
      setProjectTerminals((prev) =>
        mapProjectTerminal(prev, viewDockRef.current.path, (dock) =>
          withDockSide(dock, side, {
            width: window.innerWidth,
            height: window.innerHeight,
          }),
        ),
      );
    },
    [setLastDockSide, setProjectTerminals, viewDockRef],
  );

  const onProjectTerminalSize = useCallback(
    (size: number) => {
      setProjectTerminals((prev) =>
        mapProjectTerminal(prev, viewDockRef.current.path, (dock) =>
          withDockSize(dock, size, {
            width: window.innerWidth,
            height: window.innerHeight,
          }),
        ),
      );
    },
    [setProjectTerminals, viewDockRef],
  );

  const onSelectProjectTerminal = useCallback(
    (fileId: string) => {
      setProjectTerminals((prev) =>
        mapProjectTerminal(prev, viewDockRef.current.path, (dock) =>
          selectDockTerminal(dock, fileId),
        ),
      );
      focusProjectTerminal();
    },
    [focusProjectTerminal, setProjectTerminals, viewDockRef],
  );

  const onReorderProjectTerminals = useCallback(
    (ids: string[]) => {
      setProjectTerminals((prev) =>
        mapProjectTerminal(prev, viewDockRef.current.path, (dock) =>
          reorderDockTerminals(dock, orderByIds(dock.pane.files, ids)),
        ),
      );
    },
    [setProjectTerminals, viewDockRef],
  );

  const onCloseProjectTerminal = useCallback(
    (fileId: string) => {
      const dock = findProjectTerminal(
        projectTerminalsRef.current,
        viewDockRef.current.path,
      );
      const file = dock?.pane.files.find((entry) => entry.id === fileId);
      if (!file) return;
      const finishClose = () => {
        setProjectTerminals((prev) =>
          mapProjectTerminal(prev, viewDockRef.current.path, (entry) =>
            closeTerminalInDock(entry, fileId),
          ),
        );
      };
      void confirmCloseTerminal(file).then((ok) => ok && finishClose());
    },
    [projectTerminalsRef, setProjectTerminals, viewDockRef],
  );

  const onCloseOtherProjectTerminals = useCallback(
    (fileId: string) => {
      const projectPath = viewDockRef.current.path;
      const dock = findProjectTerminal(
        projectTerminalsRef.current,
        projectPath,
      );
      if (!dock?.pane.files.some((file) => file.id === fileId)) return;
      const closingFiles = dock.pane.files.filter((file) => file.id !== fileId);
      if (closingFiles.length === 0) return;
      const closingIds = new Set(closingFiles.map((file) => file.id));

      const finishClose = () => {
        setProjectTerminals((prev) =>
          mapProjectTerminal(prev, projectPath, (entry) => {
            if (!entry.pane.files.some((file) => file.id === fileId)) {
              return entry;
            }
            const files = entry.pane.files.filter(
              (file) => !closingIds.has(file.id),
            );
            return {
              ...entry,
              pane: { ...entry.pane, files, activeFileId: fileId },
            };
          }),
        );
      };

      void confirmCloseTerminals(closingFiles).then(
        (ok) => ok && finishClose(),
      );
    },
    [projectTerminalsRef, setProjectTerminals, viewDockRef],
  );

  const onTerminalMetaChange = useCallback(
    (fileId: string, patch: TerminalMetaPatch) => {
      setProjectTerminals((prev) => patchProjectTerminals(prev, fileId, patch));
      setTabs((prev) =>
        prev.map((tab) => updateTerminalTab(tab, fileId, patch)),
      );
    },
    [setProjectTerminals, setTabs],
  );

  return {
    focusProjectTerminal,
    openProjectTerminal,
    onToggleProjectTerminal,
    onHideProjectTerminal,
    onProjectTerminalSide,
    onProjectTerminalSize,
    onSelectProjectTerminal,
    onReorderProjectTerminals,
    onCloseProjectTerminal,
    onCloseOtherProjectTerminals,
    onTerminalMetaChange,
  };
}
