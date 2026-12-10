import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef } from "react";
import { runBrowserTabCommand } from "../../features/browser/model/browserTabCommands";
import {
  loadAutosave,
  loadKeybindingOverrides,
} from "../../features/settings/model/settings";
import { IS_MAC } from "../../platform/tauri/platform";
import {
  handleWorkspaceShortcuts,
  listenWorkspaceMenu,
  type HandleWorkspaceShortcutsContext,
  type ListenWorkspaceMenuContext,
} from "../controllers/workspaceLayoutController";

type ShortcutActions = HandleWorkspaceShortcutsContext["actions"]["current"];

type Options = {
  /** Every handler a shortcut or menu item may call; the latest is used. */
  actions: ShortcutActions;
  /** Stable refs telling which page is in front. */
  pageRefs: Omit<HandleWorkspaceShortcutsContext, "actions" | "run">;
  /** Stable refs the menu bar reads. */
  menuRefs: Omit<ListenWorkspaceMenuContext, "actions" | "run">;
};

/** Repeats of one command closer than this are one key press. */
const SHORTCUT_DEBOUNCE_MS = 80;

/** Global keyboard shortcuts and native menu commands for the workspace.
 * Returns the ref holding the latest actions. */
export function useWorkspaceShortcuts({
  actions,
  pageRefs,
  menuRefs,
}: Options) {
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  // Only refs: the first render's object stays valid for the app's life.
  const refs = useRef({ pageRefs, menuRefs });

  const debounce = useRef({ name: "", at: 0 });
  const run = useCallback((name: string, fn: () => void) => {
    const now = performance.now();
    if (
      name === debounce.current.name &&
      now - debounce.current.at < SHORTCUT_DEBOUNCE_MS
    )
      return;
    debounce.current = { name, at: now };
    // Tab shortcuts act on Browser tabs while Browser has focus.
    if (runBrowserTabCommand(name)) return;
    fn();
  }, []);

  useEffect(() => {
    if (!IS_MAC) return;
    void invoke("autosave_set_enabled", { enabled: loadAutosave() }).catch(
      console.error,
    );
    void invoke("keybindings_set_overrides", {
      overrides: loadKeybindingOverrides(),
    }).catch(console.error);
  }, []);

  useEffect(
    () =>
      handleWorkspaceShortcuts({
        ...refs.current.pageRefs,
        actions: actionsRef,
        run,
      }),
    [run],
  );

  useEffect(
    () =>
      listenWorkspaceMenu({
        ...refs.current.menuRefs,
        actions: actionsRef,
        run,
      }),
    [run],
  );

  return actionsRef;
}
