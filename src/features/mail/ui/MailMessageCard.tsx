import { useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ChevronDown, Download, LoaderCircle } from "../../../shared/ui/icons";
import type { MailAttachmentItem, MailMessage } from "../model/mail";
import {
  downloadMailAttachment,
  senderName,
  splitTextWithLinks,
} from "../model/mail";
import { HiddenTextNotice } from "./HiddenTextNotice";

const detail = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** A mail's text with its web addresses openable, as the mail itself wrote
 *  them. A click stays in Irgatos: the browser opens through Tauri. */
function LinkedText({ text }: { text: string }) {
  return (
    <>
      {splitTextWithLinks(text).map((part, index) =>
        part.kind === "link" ? (
          <a
            key={index}
            href={part.href}
            title={part.href}
            onClick={(event) => {
              event.preventDefault();
              void openUrl(part.href).catch(() => undefined);
            }}
            className="break-all text-accent hover:underline"
          >
            {part.text}
          </a>
        ) : (
          <span key={index}>{part.text}</span>
        ),
      )}
    </>
  );
}

/** One message of a thread in its own box: the user's own messages tinted
 *  with the accent and set to the right, everyone else's neutral and to the
 *  left. The earlier conversation a message quotes is folded away. */
export function MailMessageCard({
  account,
  message: m,
  mine,
  time,
}: {
  /** The mailbox the message was read from; a download needs it. */
  account: string;
  message: MailMessage;
  mine: boolean;
  time: string;
}) {
  const [showQuoted, setShowQuoted] = useState(false);
  const [downloading, setDownloading] = useState<string | null>(null);
  const [saved, setSaved] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<string | null>(null);

  /** `to` and `cc`, without a dangling "to " when a message has no recipient. */
  const recipients = [m.to ? `to ${m.to}` : "", m.cc ? `cc ${m.cc}` : ""]
    .filter(Boolean)
    .join(", ");

  const download = async (item: MailAttachmentItem) => {
    setDownloading(item.attachmentId);
    setFailure(null);
    try {
      const path = await downloadMailAttachment(
        account,
        item.messageId,
        item.attachmentId,
        item.filename,
      );
      setSaved((current) => ({ ...current, [item.attachmentId]: path }));
    } catch (error: unknown) {
      setFailure(detail(error));
    } finally {
      setDownloading(null);
    }
  };

  return (
    <article
      data-abx-message
      data-mine={mine || undefined}
      className={`mb-3 rounded-lg border px-3 py-2 ${
        mine
          ? "ml-10 border-accent/30 bg-accent/[0.09]"
          : "mr-10 border-stroke bg-content/[0.04]"
      }`}
    >
      <header className="flex items-baseline gap-2 text-[12px]">
        <span
          className={`min-w-0 flex-1 truncate font-medium ${
            mine ? "text-accent" : ""
          }`}
          title={m.from}
        >
          {mine ? "You" : senderName(m.from)}
        </span>
        <span className="shrink-0 tabular-nums text-content/45">{time}</span>
      </header>
      {recipients ? (
        <p className="truncate text-[11px] text-content/45" title={recipients}>
          {recipients}
        </p>
      ) : null}
      <div className="mt-2 select-text whitespace-pre-wrap break-words text-[13px] leading-relaxed">
        {m.body ? (
          <LinkedText text={m.body} />
        ) : (
          <span className="text-content/40">(no text)</span>
        )}
      </div>
      {m.quoted ? (
        <div className="mt-2">
          <button
            type="button"
            onClick={() => setShowQuoted((value) => !value)}
            aria-expanded={showQuoted}
            className="flex items-center gap-1 rounded px-1 text-[11px] text-content/50 hover:bg-content/5 hover:text-content"
          >
            <ChevronDown
              className={`size-3 transition-transform ${
                showQuoted ? "rotate-180" : ""
              }`}
              strokeWidth={1.75}
            />
            {showQuoted ? "Hide quoted text" : "Show quoted text"}
          </button>
          {showQuoted ? (
            <div className="mt-1.5 select-text whitespace-pre-wrap break-words border-l-2 border-content/15 pl-3 text-[12px] leading-relaxed text-content/55">
              <LinkedText text={m.quoted} />
            </div>
          ) : null}
        </div>
      ) : null}
      <HiddenTextNotice parts={m.hidden ?? []} />
      {m.attachments.length ? (
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-content/50">
          <span>Attachments:</span>
          {m.attachments.map((name, index) => {
            const byIndex = m.attachmentItems?.[index];
            const item =
              byIndex?.filename === name
                ? byIndex
                : m.attachmentItems?.find((entry) => entry.filename === name);
            const key = item?.attachmentId ?? `${name}-${index}`;
            const path = item ? saved[item.attachmentId] : undefined;
            if (!item)
              return (
                <span key={key} className="text-content/70">
                  {name}
                </span>
              );
            return (
              <span key={key} className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={downloading !== null}
                  onClick={() => void download(item)}
                  title={path ? `Saved to ${path}` : `Download ${name}`}
                  className="flex items-center gap-1 rounded px-1 text-content/75 hover:bg-content/5 hover:text-content disabled:opacity-50"
                >
                  {downloading === item.attachmentId ? (
                    <LoaderCircle className="size-3 animate-spin" strokeWidth={1.75} />
                  ) : (
                    <Download className="size-3" strokeWidth={1.75} />
                  )}
                  <span className="max-w-[220px] truncate">{name}</span>
                </button>
                {path ? (
                  <span
                    className="max-w-[220px] truncate text-content/40"
                    title={path}
                  >
                    saved
                  </span>
                ) : null}
              </span>
            );
          })}
          {failure ? (
            <p className="w-full break-words text-red-400">
              Could not download: {failure}
            </p>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}
