import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, formatCode, login, loginErrorText } from "./client";

/** The `?code=` a boss's invite link carries, if any. */
export function codeFromUrl(): string {
  return new URLSearchParams(window.location.search).get("code") ?? "";
}

/** Drops `?code=` so the code never stays in history or a screenshot. */
export function scrubCodeFromUrl() {
  const url = new URL(window.location.href);
  if (!url.searchParams.has("code")) return;
  url.searchParams.delete("code");
  window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
}

export function LoginView({
  initialCode = "",
  notice,
  onSignedIn,
}: {
  initialCode?: string;
  notice?: string;
  onSignedIn: () => Promise<void>;
}) {
  const [code, setCode] = useState(() => formatCode(initialCode));
  const [error, setError] = useState(notice ?? "");
  const [waitUntil, setWaitUntil] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const tried = useRef(false);

  const wait = Math.max(0, Math.ceil((waitUntil - now) / 1000));
  useEffect(() => {
    if (!waitUntil) return;
    const timer = setInterval(() => {
      const at = Date.now();
      setNow(at);
      if (at >= waitUntil) {
        setWaitUntil(0);
        setError("");
      }
    }, 500);
    return () => clearInterval(timer);
  }, [waitUntil]);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (busy || wait > 0 || !code.trim()) return;
    setBusy(true);
    setError("");
    try {
      await login(code);
      await onSignedIn();
    } catch (failure) {
      setError(loginErrorText(failure));
      if (failure instanceof ApiError && failure.status === 429) {
        const at = Date.now();
        setNow(at);
        setWaitUntil(at + (failure.retryAfter ?? 30) * 1000);
      }
      setBusy(false);
    }
  };

  // An invite link signs in by itself once; a wrong code waits for the person.
  useEffect(() => {
    if (!initialCode || tried.current) return;
    tried.current = true;
    void submit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <main className="tp-login">
      <form className="tp-login-card" onSubmit={submit}>
        <div className="tp-login-mark" aria-hidden="true">
          I
        </div>
        <h1>Irgatos Ekip Portalı</h1>
        <p className="tp-muted">
          Yöneticinizin verdiği erişim kodu ile giriş yapın.
        </p>
        <label className="tp-field">
          <span>Erişim Kodu</span>
          <input
            name="code"
            value={code}
            onChange={(e) => setCode(formatCode(e.target.value))}
            placeholder="IRG-XXXX-XXXX-XXXX"
            autoComplete="one-time-code"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            inputMode="text"
            autoFocus
          />
        </label>
        {error && (
          <p className="tp-error" role="alert">
            {error}
            {wait > 0 && ` (${wait} sn)`}
          </p>
        )}
        <button
          type="submit"
          className="tp-button tp-primary"
          disabled={busy || wait > 0 || !code.trim()}
        >
          {busy ? "Giriş yapılıyor…" : wait > 0 ? `${wait} sn bekleyin` : "Giriş Yap"}
        </button>
      </form>
    </main>
  );
}
