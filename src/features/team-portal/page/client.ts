/**
 * Talks to the Team Portal server on the boss's Mac. Every reply is
 * `{ ok, result | error }`; the session rides in an HttpOnly cookie.
 */

export type AccessLevel = "read_only" | "standard";

export interface TeamMember {
  id: string;
  name: string;
  accessLevel: AccessLevel;
  approvalPolicy: "ask_boss" | "auto_deny";
  dailyMessageLimit: number;
  messagesToday: number;
  expiresAt: number | null;
}

export interface TeamIrgat {
  id: string;
  name: string;
  description: string;
  avatar?: string;
  color?: string;
}

export interface TeamChatSummary {
  id: string;
  irgatId: string;
  irgatName: string;
  title: string;
  updatedAt: number;
  busy: boolean;
  waitingForApproval: boolean;
}

export interface TeamAttachment {
  name: string;
  mime?: string;
}

export interface TeamMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt?: number;
  attachments?: TeamAttachment[];
}

export interface TeamChat extends TeamChatSummary {
  messages: TeamMessage[];
}

export interface TeamMe {
  member: TeamMember;
  irgats: TeamIrgat[];
}

export interface TeamUpload {
  uploadId: string;
  name: string;
  mime: string;
  size: number;
}

export const MAX_FILES = 10;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

/** A refused call: `status` 0 means the server could not be reached. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter: number | null = null,
  ) {
    super(message);
  }
}

const signedOutListeners = new Set<() => void>();

/** Called whenever any call finds the session gone (revoked, expired, logged out). */
export function onSignedOut(listener: () => void) {
  signedOutListeners.add(listener);
  return () => void signedOutListeners.delete(listener);
}

async function call<T>(url: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      credentials: "same-origin",
      cache: "no-store",
    });
  } catch {
    throw new ApiError("Sunucuya ulaşılamıyor.", 0);
  }
  const body = (await response.json().catch(() => null)) as
    | { ok: true; result: T }
    | { ok: false; error?: string }
    | null;
  if (body?.ok && response.ok) return body.result;
  const error = (body && !body.ok && body.error) || `Hata ${response.status}`;
  // Logging in with a wrong code is also a 401, but there is no session to end.
  if (response.status === 401 && url !== "/api/login") {
    for (const listener of signedOutListeners) listener();
  }
  const retry = Number(response.headers.get("Retry-After"));
  throw new ApiError(
    error,
    response.status,
    Number.isFinite(retry) && retry > 0 ? retry : null,
  );
}

function post<T>(url: string, body: unknown): Promise<T> {
  return call<T>(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export const login = (code: string) =>
  post<{ name: string }>("/api/login", { code });

export const logout = () => post<Record<string, never>>("/api/logout", {});

export const fetchMe = () => call<TeamMe>("/api/me");

export const fetchChats = () =>
  call<{ chats: TeamChatSummary[] }>("/api/chats").then((r) => r.chats);

export const fetchChat = (id: string) =>
  call<{ chat: TeamChat }>(`/api/chats/${encodeURIComponent(id)}`).then(
    (r) => r.chat,
  );

export const createChat = (input: {
  irgatId: string;
  text: string;
  title?: string;
  files?: string[];
}) =>
  post<{ sessionId: string; chat: TeamChatSummary }>("/api/chats", input);

export const sendMessage = (id: string, text: string, files: string[] = []) =>
  post<{ sent: true }>(`/api/chats/${encodeURIComponent(id)}/send`, {
    text,
    files,
  });

/** Sends the file as the raw body; the server decodes the URL-encoded name. */
export function uploadFile(file: File): Promise<TeamUpload> {
  if (file.size > MAX_FILE_BYTES) {
    return Promise.reject(
      new ApiError(`"${file.name}" 10 MB sınırını aşıyor.`, 413),
    );
  }
  return call<TeamUpload>("/api/upload", {
    method: "POST",
    headers: {
      "Content-Type": file.type || "application/octet-stream",
      "X-File-Name": encodeURIComponent(file.name || "dosya"),
    },
    body: file,
  });
}

/** A friendly Turkish line for a refused login. */
export function loginErrorText(error: unknown): string {
  if (!(error instanceof ApiError)) return "Bir şeyler ters gitti. Tekrar deneyin.";
  switch (error.status) {
    case 0:
      return "Sunucuya ulaşılamıyor. Bağlantınızı kontrol edip tekrar deneyin.";
    case 401:
      return "Bu erişim kodu geçerli değil. Kodu kontrol edip tekrar deneyin.";
    case 403:
      return "Bu kodun süresi dolmuş ya da iptal edilmiş. Yöneticinizden yeni kod isteyin.";
    case 429:
      return "Çok fazla deneme yapıldı. Biraz bekleyip tekrar deneyin.";
    case 502:
    case 503:
    case 504:
      return "Irgatos şu anda yanıt vermiyor. Biraz sonra tekrar deneyin.";
    default:
      return "Giriş şu anda yapılamıyor. Biraz sonra tekrar deneyin.";
  }
}

/** A friendly Turkish line for a refused chat call. */
export function chatErrorText(error: unknown): string {
  if (!(error instanceof ApiError)) return "Bir şeyler ters gitti. Tekrar deneyin.";
  switch (error.status) {
    case 0:
      return "Sunucuya ulaşılamıyor. Bağlantı geri gelince tekrar deneyin.";
    case 413:
      return error.message.includes("10 MB")
        ? "Dosya 10 MB sınırını aşıyor."
        : "Mesaj çok uzun.";
    case 429:
      return error.retryAfter
        ? "Sunucu meşgul. Birkaç saniye sonra tekrar deneyin."
        : "Bugünkü mesaj sınırınıza ulaştınız.";
    case 403:
      return "Bu işlem için izniniz yok.";
    case 400:
      return "İstek gönderilemedi. Ekleri yeniden ekleyip tekrar deneyin.";
    case 502:
    case 503:
    case 504:
      return "Irgatos şu anda yanıt vermiyor. Biraz sonra tekrar deneyin.";
    default:
      // Server messages are English; this page speaks Turkish only.
      return "Bir şeyler ters gitti. Tekrar deneyin.";
  }
}

/**
 * The code as `IRG-XXXX-XXXX-XXXX`, however it was typed: any case, with
 * spaces or dashes. The server reads the same forms, so this is cosmetic.
 */
export function formatCode(typed: string): string {
  let body = typed.toUpperCase().replace(/[^0-9A-Z]/g, "");
  if (!body) return "";
  if ("IRG".startsWith(body)) return body;
  if (body.startsWith("IRG")) body = body.slice(3);
  const groups = body.slice(0, 12).match(/.{1,4}/g) ?? [];
  return ["IRG", ...groups].join("-");
}
