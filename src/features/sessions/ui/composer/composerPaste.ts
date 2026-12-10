import type { ClipboardEvent, MutableRefObject } from "react";
import {
  isFileReferenceText,
  messageFilesFromClipboard,
  nativeClipboardAttachments,
} from "../../../../platform/tauri/clipboard";
import {
  captureDraft,
  dropPastedText,
  insertRestoredText,
} from "../../../../shared/lib/draftRestore";
import {
  attachmentsFromFiles,
  filesFromClipboard,
  revokeAttachment,
} from "../../model/attachments";
import type { Attachment } from "../../model/session";

export type ComposerPasteDeps = {
  /** Bumped when the draft is cleared, so a late file read cannot land on the next one. */
  pasteGenerationRef: MutableRefObject<number>;
  attachmentsSupported: boolean;
  rememberAttachmentRead: (work: Promise<void>) => void;
  addAttachments: (incoming: Attachment[]) => void;
  setPasteError: (error: string | null) => void;
};

/** Turns pasted files, images and file URIs into attachments. */
export function handleComposerPaste(
  e: ClipboardEvent<HTMLTextAreaElement>,
  {
    pasteGenerationRef,
    attachmentsSupported,
    rememberAttachmentRead,
    addAttachments,
    setPasteError,
  }: ComposerPasteDeps,
) {
  setPasteError(null);
  const messageFiles = messageFilesFromClipboard(e.clipboardData);
  if (messageFiles) {
    e.preventDefault();
    const generation = pasteGenerationRef.current;
    const captured = captureDraft(e.currentTarget);
    const text = e.clipboardData.getData("text/plain");
    if (captured) insertRestoredText(captured, text);
    if (!attachmentsSupported) return;
    rememberAttachmentRead(
      attachmentsFromFiles(messageFiles).then((pasted) => {
        if (pasteGenerationRef.current !== generation) {
          pasted.forEach(revokeAttachment);
          return;
        }
        addAttachments(pasted);
      }),
    );
    return;
  }
  const files = filesFromClipboard(e.clipboardData);
  if (files.length === 0) {
    // A webview reports a paste as text only, so a screenshot or a file
    // copied in a file manager arrives with nothing to attach; both live on
    // the native clipboard.
    if (!attachmentsSupported) return;
    const text = e.clipboardData.getData("text/plain");
    // Prose and whitespace alike are the webview's to insert.
    if (text && !isFileReferenceText(text)) return;
    // A file URI becomes a chip, so it is kept out of the draft; with no text
    // at all the paste carried an image the webview cannot see.
    e.preventDefault();
    // Captured before the read crosses an IPC hop. Send and draft reset bump
    // the generation, so a finished read cannot attach onto a draft that is gone.
    const generation = pasteGenerationRef.current;
    const captured = isFileReferenceText(text)
      ? captureDraft(e.currentTarget)
      : null;
    rememberAttachmentRead(
      nativeClipboardAttachments(text)
        .then(({ files: pasted, warning }) => {
          if (pasteGenerationRef.current !== generation) {
            pasted.forEach(revokeAttachment);
            return;
          }
          if (pasted.length) {
            // WebKit can insert the URI after preventDefault. The chip
            // replaces it, so the draft must not keep that text.
            if (captured) dropPastedText(captured, text);
            addAttachments(pasted);
          } else if (captured) insertRestoredText(captured, text);
          if (warning) setPasteError(warning);
        })
        .catch((reason: unknown) => {
          if (pasteGenerationRef.current !== generation) return;
          setPasteError(
            reason instanceof Error ? reason.message : String(reason),
          );
        }),
    );
    return;
  }
  e.preventDefault();
  if (!attachmentsSupported) return;
  const generation = pasteGenerationRef.current;
  rememberAttachmentRead(
    attachmentsFromFiles(files).then((pasted) => {
      if (pasteGenerationRef.current !== generation) {
        pasted.forEach(revokeAttachment);
        return;
      }
      addAttachments(pasted);
    }),
  );
}
