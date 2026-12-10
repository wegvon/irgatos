import { useEffect, type RefObject } from "react";
import { resizeComposer } from "../../model/composerResize";
import {
  appendToDraft,
  INSERT_SESSION_MESSAGE_EVENT,
  INSERT_SESSION_REFERENCE_EVENT,
  type InsertSessionMessageRequest,
  type InsertSessionReferenceRequest,
} from "../../model/sessionReferenceEvents";

/**
 * Accepts session references and messages other surfaces insert into this
 * session's draft. `apply` records the new text the way typing would.
 */
export function useSessionInsertEvents({
  field,
  sessionId,
  remote,
  apply,
}: {
  field: RefObject<HTMLTextAreaElement | null>;
  sessionId?: string;
  remote: boolean;
  apply: (text: string) => void;
}) {
  useEffect(() => {
    if (!sessionId || remote) return;
    const onInsert = (event: Event) => {
      const detail = (event as CustomEvent<InsertSessionReferenceRequest>)
        .detail;
      const el = field.current;
      if (!el || detail?.targetSessionId !== sessionId || detail.handled)
        return;
      detail.handled = true;
      const token = `@${detail.label}`;
      const next = !el.value.trim()
        ? `${token} `
        : `${el.value}${/\s$/.test(el.value) ? "" : " "}${token} `;
      el.value = next;
      resizeComposer(el);
      el.setSelectionRange(next.length, next.length);
      apply(next);
    };
    window.addEventListener(INSERT_SESSION_REFERENCE_EVENT, onInsert);
    return () =>
      window.removeEventListener(INSERT_SESSION_REFERENCE_EVENT, onInsert);
  }, [apply, field, remote, sessionId]);

  useEffect(() => {
    if (!sessionId || remote) return;
    const onInsert = (event: Event) => {
      const detail = (event as CustomEvent<InsertSessionMessageRequest>).detail;
      const el = field.current;
      if (!el || detail?.targetSessionId !== sessionId || detail.handled)
        return;
      detail.handled = true;
      const next = detail.replace
        ? detail.text
        : appendToDraft(el.value, detail.text);
      el.value = next;
      resizeComposer(el);
      el.setSelectionRange(next.length, next.length);
      apply(next);
      if (detail.focus) el.focus();
    };
    window.addEventListener(INSERT_SESSION_MESSAGE_EVENT, onInsert);
    return () =>
      window.removeEventListener(INSERT_SESSION_MESSAGE_EVENT, onInsert);
  }, [apply, field, remote, sessionId]);
}
