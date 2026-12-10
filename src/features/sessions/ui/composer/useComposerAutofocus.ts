import { useEffect, type RefObject } from "react";

/**
 * Focuses the composer when its session becomes the focused one, unless a
 * picker or another visible composer already holds focus.
 */
export function useComposerAutofocus({
  field,
  focused,
  disabled,
  question,
  busy,
  focusToken,
}: {
  field: RefObject<HTMLTextAreaElement | null>;
  focused: boolean;
  disabled: boolean;
  /** Changes here (and in `busy`, `focusToken`) retry the focus. */
  question: unknown;
  busy: boolean;
  focusToken?: number;
}) {
  useEffect(() => {
    if (!focused || disabled) return;

    const composer = field.current?.closest("[data-composer]");
    const activeComposer = document.activeElement?.closest("[data-composer]");
    const activeComposerHidden = activeComposer?.closest(
      '[aria-hidden="true"], [inert]',
    );
    // Inactive workspace tabs stay mounted, so focus can still be sitting in
    // their composer when a new session becomes active. Only preserve focus
    // for another composer that is still visible (for example, a split pane).
    if (activeComposer && activeComposer !== composer && !activeComposerHidden)
      return;

    if (
      composer?.querySelector(
        "[data-skill-picker], [data-session-folder-picker], [data-mention-picker], [data-mcp-picker], [data-composer-plus], [data-question-form]",
      )
    )
      return;
    // Model/access/branch/settings/file pickers render through a portal into
    // document.body (see Popover.tsx), so they never appear under this
    // composer's own DOM subtree — check the whole document for those.
    if (
      document.querySelector(
        "[data-model-picker], [data-access-picker], [data-model-settings], [data-file-picker], [data-branch-picker]",
      )
    )
      return;
    field.current?.focus();
  }, [disabled, field, focused, question, busy, focusToken]);
}
