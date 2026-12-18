import { useEffect, useRef } from "react";
import type { TeamChat, TeamIrgat } from "./client";
import { Markdown } from "./Markdown";

export const APPROVAL_TEXT =
  "Yönetici onayı bekleniyor — onaylandığında işlem otomatik devam edecek.";

/** One chat's messages, or a calm start screen for a new chat. */
export function ChatThread({
  chat,
  irgat,
  loading,
}: {
  chat: TeamChat | null;
  irgat?: TeamIrgat;
  loading: boolean;
}) {
  const end = useRef<HTMLDivElement>(null);
  const count = chat?.messages.length ?? 0;
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "end" });
  }, [count, chat?.busy, chat?.id]);

  if (!chat) {
    return (
      <div className="tp-thread tp-empty">
        {loading ? (
          <p className="tp-muted">Yükleniyor…</p>
        ) : (
          <>
            <h2>{irgat ? `${irgat.name} ile yeni sohbet` : "Yeni sohbet"}</h2>
            <p className="tp-muted">
              {irgat?.description || "Sorunuzu ya da isteğinizi aşağıya yazın."}
            </p>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="tp-thread" aria-live="polite">
      {chat.waitingForApproval && (
        <div className="tp-approval" role="status">
          <span className="tp-dot tp-amber" aria-hidden="true" />
          {APPROVAL_TEXT}
        </div>
      )}
      {chat.messages.map((message) => (
        <article key={message.id} className={`tp-message tp-${message.role}`}>
          {message.role === "assistant" ? (
            <Markdown text={message.text} />
          ) : (
            <p className="tp-user-text" dir="auto">
              {message.text}
            </p>
          )}
          {!!message.attachments?.length && (
            <ul className="tp-chips" aria-label="Ekler">
              {message.attachments.map((file, i) => (
                <li key={i} className="tp-chip">
                  <span>{file.name}</span>
                </li>
              ))}
            </ul>
          )}
        </article>
      ))}
      {chat.busy && !chat.waitingForApproval && (
        <div className="tp-working" role="status">
          <span className="tp-typing" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          {chat.irgatName} çalışıyor…
        </div>
      )}
      <div ref={end} />
    </div>
  );
}
