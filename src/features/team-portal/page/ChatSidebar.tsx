import type { TeamChatSummary, TeamIrgat, TeamMember } from "./client";

export function quotaLabel(member: TeamMember): string {
  return member.dailyMessageLimit === 0
    ? "Limitsiz"
    : `${member.messagesToday} / ${member.dailyMessageLimit} mesaj`;
}

export function quotaExhausted(member: TeamMember): boolean {
  return (
    member.dailyMessageLimit > 0 && member.messagesToday >= member.dailyMessageLimit
  );
}

export function ChatSidebar({
  member,
  irgats,
  chats,
  activeId,
  irgatId,
  open,
  onSelectIrgat,
  onNewChat,
  onOpenChat,
  onLogout,
  onClose,
}: {
  member: TeamMember;
  irgats: TeamIrgat[];
  chats: TeamChatSummary[];
  activeId: string | null;
  irgatId: string | null;
  open: boolean;
  onSelectIrgat: (id: string) => void;
  onNewChat: () => void;
  onOpenChat: (id: string) => void;
  onLogout: () => void;
  onClose: () => void;
}) {
  return (
    <>
      {open && <div className="tp-scrim" onClick={onClose} aria-hidden="true" />}
      <aside className={`tp-sidebar${open ? " tp-open" : ""}`} aria-label="Kenar çubuğu">
        <div className="tp-profile">
          <div className="tp-profile-name">{member.name}</div>
          <div className="tp-badges">
            <span className={`tp-badge${quotaExhausted(member) ? " tp-badge-warn" : ""}`}>
              {quotaLabel(member)}
            </span>
            {member.accessLevel === "read_only" && (
              <span
                className="tp-badge"
                title="Irgat sizin için yalnızca bilgi okur ve yanıtlar; değişiklik yapmaz."
              >
                Salt Okunur
              </span>
            )}
          </div>
          <button type="button" className="tp-button tp-ghost tp-logout" onClick={onLogout}>
            Çıkış
          </button>
        </div>

        <section className="tp-section">
          <h2 className="tp-section-title">Irgatlar</h2>
          {irgats.length === 0 ? (
            <p className="tp-muted tp-small">Size henüz bir Irgat atanmadı.</p>
          ) : (
            <ul className="tp-irgats" role="radiogroup" aria-label="Irgat seçin">
              {irgats.map((irgat) => (
                <li key={irgat.id}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={irgat.id === irgatId}
                    className={`tp-irgat${irgat.id === irgatId ? " tp-selected" : ""}`}
                    title={irgat.description}
                    onClick={() => onSelectIrgat(irgat.id)}
                  >
                    <span
                      className="tp-avatar"
                      style={irgat.color ? { background: irgat.color } : undefined}
                      aria-hidden="true"
                    >
                      {irgat.avatar || irgat.name.slice(0, 1).toUpperCase()}
                    </span>
                    <span className="tp-irgat-name">{irgat.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <button
            type="button"
            className="tp-button tp-primary tp-new"
            disabled={!irgatId}
            onClick={onNewChat}
          >
            Yeni Sohbet
          </button>
        </section>

        <section className="tp-section tp-history">
          <h2 className="tp-section-title">Sohbetlerim</h2>
          {chats.length === 0 ? (
            <p className="tp-muted tp-small">Henüz sohbetiniz yok.</p>
          ) : (
            <ul className="tp-chat-list">
              {chats.map((chat) => (
                <li key={chat.id}>
                  <button
                    type="button"
                    className={`tp-chat-item${chat.id === activeId ? " tp-selected" : ""}`}
                    aria-current={chat.id === activeId ? "page" : undefined}
                    onClick={() => onOpenChat(chat.id)}
                  >
                    <span className="tp-chat-title">{chat.title || "Yeni sohbet"}</span>
                    <span className="tp-chat-meta">
                      {chat.irgatName}
                      {chat.waitingForApproval ? (
                        <span className="tp-dot tp-amber" title="Onay bekliyor">
                          <span className="tp-sr">Onay bekliyor</span>
                        </span>
                      ) : chat.busy ? (
                        <span className="tp-spinner" title="Çalışıyor">
                          <span className="tp-sr">Çalışıyor</span>
                        </span>
                      ) : null}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </aside>
    </>
  );
}
