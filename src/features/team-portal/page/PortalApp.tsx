import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ApiError,
  createChat,
  fetchChat,
  fetchChats,
  fetchMe,
  loginErrorText,
  logout,
  onSignedOut,
  sendMessage,
  type TeamChat,
  type TeamChatSummary,
  type TeamMe,
  type TeamUpload,
} from "./client";
import { ChatSidebar, quotaExhausted } from "./ChatSidebar";
import { ChatThread } from "./ChatThread";
import { Composer } from "./Composer";
import { useLiveUpdates, type SourceFactory } from "./live";
import { codeFromUrl, LoginView, scrubCodeFromUrl } from "./LoginView";
import { useTheme } from "./theme";

const SESSION_ENDED = "Oturumunuz sona erdi. Lütfen erişim kodunuzla tekrar giriş yapın.";

type Phase = "checking" | "login" | "app";

/** The staff portal: login, then the member's own chats with their Irgats. */
export function PortalApp({ createSource }: { createSource?: SourceFactory }) {
  const [code] = useState(codeFromUrl);
  const [phase, setPhase] = useState<Phase>("checking");
  const [notice, setNotice] = useState("");
  const [me, setMe] = useState<TeamMe | null>(null);
  const [chats, setChats] = useState<TeamChatSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [chat, setChat] = useState<TeamChat | null>(null);
  const [loadingChat, setLoadingChat] = useState(false);
  const [irgatId, setIrgatId] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [theme, toggleTheme] = useTheme();
  const active = useRef<string | null>(null);
  active.current = activeId;

  useEffect(() => {
    scrubCodeFromUrl();
    fetchMe().then(
      (result) => {
        setMe(result);
        setPhase("app");
      },
      (failure) => {
        // Only "not signed in" is quiet; an outage must not look like one.
        if (!(failure instanceof ApiError && failure.status === 401)) {
          setNotice(loginErrorText(failure));
        }
        setPhase("login");
      },
    );
  }, []);

  const toLogin = useCallback((message: string) => {
    setPhase("login");
    setNotice(message);
    setMe(null);
    setChats([]);
    setChat(null);
    setActiveId(null);
    setIrgatId(null);
    active.current = null;
  }, []);

  // Only a signed-in page ends a session; the first check's 401 is just "not yet".
  const inApp = useRef(false);
  inApp.current = phase === "app";
  useEffect(
    () => onSignedOut(() => inApp.current && toLogin(SESSION_ENDED)),
    [toLogin],
  );

  const loadChat = useCallback(async (id: string) => {
    try {
      const loaded = await fetchChat(id);
      if (active.current === id) setChat(loaded);
    } catch {
      // A failed refresh keeps what is on screen; 401 is handled globally.
    } finally {
      if (active.current === id) setLoadingChat(false);
    }
  }, []);

  const refresh = useCallback(() => {
    fetchChats().then(setChats, () => undefined);
    if (active.current) void loadChat(active.current);
  }, [loadChat]);

  const refreshMe = useCallback(() => {
    fetchMe().then(setMe, () => undefined);
  }, []);

  // Throws when the workspace cannot load, so the login form shows why.
  const signedIn = async () => {
    const result = await fetchMe();
    setNotice("");
    setMe(result);
    setPhase("app");
  };

  // One Irgat: nothing to choose.
  const irgats = useMemo(() => me?.irgats ?? [], [me]);
  useEffect(() => {
    if (irgats.length === 1 && !irgatId) setIrgatId(irgats[0].id);
  }, [irgats, irgatId]);

  useEffect(() => {
    if (phase === "app") refresh();
  }, [phase, refresh]);

  const busy = !!chat?.busy || chats.some((c) => c.busy);
  const live = useLiveUpdates(phase === "app", busy, refresh, createSource);

  const openChat = (id: string) => {
    setSidebarOpen(false);
    if (id === activeId) return;
    setActiveId(id);
    active.current = id;
    setChat(null);
    setLoadingChat(true);
    void loadChat(id);
  };

  const newChat = () => {
    setSidebarOpen(false);
    setActiveId(null);
    active.current = null;
    setChat(null);
  };

  const send = async (text: string, files: TeamUpload[]) => {
    const ids = files.map((f) => f.uploadId);
    try {
      if (activeId) {
        await sendMessage(activeId, text, ids);
        void loadChat(activeId);
      } else {
        if (!irgatId) return false;
        const created = await createChat({ irgatId, text, files: ids });
        active.current = created.sessionId;
        setActiveId(created.sessionId);
        setChats((all) => [created.chat, ...all.filter((c) => c.id !== created.chat.id)]);
        setLoadingChat(true);
        void loadChat(created.sessionId);
      }
      return true;
    } finally {
      refreshMe();
      fetchChats().then(setChats, () => undefined);
    }
  };

  const signOut = async () => {
    await logout().catch(() => undefined);
    toLogin("");
  };

  if (phase === "checking") {
    return (
      <main className="tp-login">
        <p className="tp-muted">Yükleniyor…</p>
      </main>
    );
  }

  if (phase === "login" || !me) {
    return (
      <LoginView
        // A fresh form after a sign-out; an invite code only on first load.
        key={notice}
        initialCode={notice === SESSION_ENDED ? "" : code}
        notice={notice}
        onSignedIn={signedIn}
      />
    );
  }

  const member = me.member;
  const irgat = irgats.find((i) => i.id === (chat?.irgatId ?? irgatId));
  const disabledReason = quotaExhausted(member)
    ? "Bugünkü mesaj sınırınıza ulaştınız. Yarın tekrar yazabilirsiniz."
    : !activeId && !irgatId
      ? irgats.length
        ? "Başlamak için soldan bir Irgat seçin."
        : "Size henüz bir Irgat atanmadı. Yöneticinizle görüşün."
      : undefined;

  return (
    <div className="tp-app">
      <ChatSidebar
        member={member}
        irgats={irgats}
        chats={chats}
        activeId={activeId}
        irgatId={irgatId}
        open={sidebarOpen}
        onSelectIrgat={(id) => {
          setIrgatId(id);
          newChat();
        }}
        onNewChat={newChat}
        onOpenChat={openChat}
        onLogout={() => void signOut()}
        onClose={() => setSidebarOpen(false)}
      />
      <main className="tp-main">
        <header className="tp-header">
          <button
            type="button"
            className="tp-icon-button tp-menu"
            aria-label="Menü"
            onClick={() => setSidebarOpen(true)}
          >
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
              <path d="M4 7h16M4 12h16M4 17h16" stroke="currentColor" strokeWidth="1.8" />
            </svg>
          </button>
          <h1 className="tp-title">
            {chat?.title || (activeId ? "Sohbet" : "Yeni sohbet")}
            {irgat && <span className="tp-subtitle">{irgat.name}</span>}
          </h1>
          {live === "down" && (
            <span className="tp-offline" role="status">
              Yeniden bağlanıyor…
            </span>
          )}
          <button
            type="button"
            className="tp-icon-button"
            aria-label={theme === "dark" ? "Açık temaya geç" : "Koyu temaya geç"}
            title={theme === "dark" ? "Açık tema" : "Koyu tema"}
            onClick={toggleTheme}
          >
            {theme === "dark" ? "☀" : "☾"}
          </button>
        </header>
        <ChatThread chat={chat} irgat={irgat} loading={loadingChat} />
        <Composer
          key={activeId ?? "new"}
          disabledReason={disabledReason}
          placeholder={irgat ? `${irgat.name} için mesajınızı yazın…` : undefined}
          onSend={send}
        />
      </main>
    </div>
  );
}
