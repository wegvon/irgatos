// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchChats, type TeamChat, type TeamMember } from "./client";
import { POLL_MS, type LiveSource } from "./live";
import { Markdown } from "./Markdown";
import { PortalApp } from "./PortalApp";

class FakeSource implements LiveSource {
  onopen: LiveSource["onopen"] = null;
  onmessage: LiveSource["onmessage"] = null;
  onerror: LiveSource["onerror"] = null;
  closed = false;
  addEventListener() {}
  close() {
    this.closed = true;
  }
}
let sources: FakeSource[] = [];
const createSource = () => {
  const source = new FakeSource();
  sources.push(source);
  return source;
};

const member = (over: Partial<TeamMember> = {}): TeamMember => ({
  id: "m1",
  name: "Ayşe Yılmaz",
  accessLevel: "standard",
  approvalPolicy: "ask_boss",
  dailyMessageLimit: 50,
  messagesToday: 12,
  expiresAt: null,
  ...over,
});

const chat = (over: Partial<TeamChat> = {}): TeamChat => ({
  id: "s1",
  irgatId: "i1",
  irgatName: "Muhasebe",
  title: "Fatura sorusu",
  updatedAt: 1,
  busy: false,
  waitingForApproval: false,
  messages: [],
  ...over,
});

interface Server {
  signedIn: boolean;
  member: TeamMember;
  irgats: { id: string; name: string; description: string }[];
  chats: TeamChat[];
  calls: { url: string; method: string; body: unknown; headers: Record<string, string> }[];
  /** Status /api/me answers with while signed in, to fake a bridge failure. */
  meStatus?: number;
}

let server: Server;
let container: HTMLDivElement;
let root: Root;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const ok = (result: unknown) => json(200, { ok: true, result });

function route(url: string, init: RequestInit = {}): Response {
  const method = init.method ?? "GET";
  const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
  server.calls.push({ url, method, body, headers: (init.headers ?? {}) as Record<string, string> });
  if (url === "/api/login") {
    if ((body as { code: string }).code !== "IRG-ABCD-EFGH-JKMN") {
      return json(401, { ok: false, error: "That access code is not valid." });
    }
    server.signedIn = true;
    return ok({ name: server.member.name });
  }
  if (!server.signedIn) return json(401, { ok: false, error: "Sign in" });
  const summaries = () => server.chats.map(({ messages: _, ...rest }) => rest);
  if (url === "/api/me" && server.meStatus) {
    return json(server.meStatus, { ok: false, error: "Irgatos is not answering right now." });
  }
  if (url === "/api/me") return ok({ member: server.member, irgats: server.irgats });
  if (url === "/api/chats" && method === "GET") return ok({ chats: summaries() });
  if (url === "/api/upload") {
    return ok({ uploadId: "f".repeat(32), name: "fatura.pdf", mime: "application/pdf", size: 3 });
  }
  if (url === "/api/chats" && method === "POST") {
    const input = body as { text: string; files: string[] };
    const created = chat({
      id: "s9",
      title: "Yeni",
      busy: true,
      messages: [
        { id: "u1", role: "user", text: input.text, attachments: [{ name: "fatura.pdf" }] },
      ],
    });
    server.chats.unshift(created);
    server.member.messagesToday++;
    const { messages: _, ...summary } = created;
    return ok({ sessionId: created.id, chat: summary });
  }
  const match = url.match(/^\/api\/chats\/([^/]+)(\/send)?$/);
  const found = server.chats.find((c) => c.id === match?.[1]);
  if (found && match?.[2]) return ok({ sent: true });
  if (found) return ok({ chat: found });
  return json(404, { ok: false, error: "Not found" });
}

async function flush() {
  for (let i = 0; i < 5; i++) await act(async () => await Promise.resolve());
}

async function render() {
  await act(async () => root.render(createElement(PortalApp, { createSource })));
  await flush();
}

const text = () => container.textContent ?? "";
const button = (label: string) =>
  [...container.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label || b.getAttribute("aria-label") === label,
  );

function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = Object.getPrototypeOf(el) as object;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

async function click(el: Element | undefined) {
  expect(el).toBeTruthy();
  await act(async () => (el as HTMLElement).click());
  await flush();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  server = {
    signedIn: true,
    member: member(),
    irgats: [{ id: "i1", name: "Muhasebe", description: "Fatura ve ödeme soruları" }],
    chats: [],
    calls: [],
  };
  sources = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => route(url, init)));
  window.history.replaceState(null, "", "/team.html");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("team portal page", () => {
  it("signs in with a ?code= link and scrubs it from the address bar", async () => {
    server.signedIn = false;
    window.history.replaceState(null, "", "/team.html?code=irg-abcd-efgh-jkmn&x=1");
    await render();
    expect(window.location.search).toBe("?x=1");
    const login = server.calls.find((c) => c.url === "/api/login");
    expect(login?.body).toEqual({ code: "IRG-ABCD-EFGH-JKMN" });
    expect(text()).toContain("Ayşe Yılmaz");
    expect(text()).toContain("12 / 50 mesaj");
    expect(text()).not.toContain("Oturumunuz sona erdi");
  });

  it("shows a friendly error for a wrong code", async () => {
    server.signedIn = false;
    await render();
    expect(text()).toContain("Irgatos Ekip Portalı");
    const input = container.querySelector("input[name=code]") as HTMLInputElement;
    await act(async () => setValue(input, "wrong code"));
    expect(input.value).toBe("IRG-WRON-GCOD-E");
    await click(button("Giriş Yap"));
    expect(container.querySelector("[role=alert]")?.textContent).toContain("geçerli değil");
  });

  it("shows the member's Irgat, auto-selects it, and the access badges", async () => {
    server.member = member({ accessLevel: "read_only", dailyMessageLimit: 0 });
    await render();
    expect(text()).toContain("Limitsiz");
    expect(text()).toContain("Salt Okunur");
    const irgat = container.querySelector("[role=radio]");
    expect(irgat?.textContent).toContain("Muhasebe");
    expect(irgat?.getAttribute("aria-checked")).toBe("true");
    expect(text()).toContain("Muhasebe ile yeni sohbet");
  });

  it("creates a chat with an attachment and sends a follow-up", async () => {
    await render();
    const picker = container.querySelector("input[type=file]") as HTMLInputElement;
    const file = new File(["abc"], "fatura.pdf", { type: "application/pdf" });
    Object.defineProperty(picker, "files", { value: [file], configurable: true });
    await act(async () => picker.dispatchEvent(new Event("change", { bubbles: true })));
    await flush();
    expect(container.querySelector(".tp-chip")?.textContent).toContain("fatura.pdf");
    const upload = server.calls.find((c) => c.url === "/api/upload");
    expect(upload?.headers["X-File-Name"]).toBe("fatura.pdf");

    const area = container.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => setValue(area, "Şubat faturasını kontrol eder misin?"));
    await act(async () =>
      area.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    await flush();
    const create = server.calls.find((c) => c.url === "/api/chats" && c.method === "POST");
    expect(create?.body).toEqual({
      irgatId: "i1",
      text: "Şubat faturasını kontrol eder misin?",
      files: ["f".repeat(32)],
    });
    expect(text()).toContain("Şubat faturasını kontrol eder misin?");
    expect(text()).toContain("Muhasebe çalışıyor");
    expect(text()).toContain("13 / 50 mesaj");

    const next = container.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => setValue(next, "Teşekkürler"));
    await click(button("Gönder"));
    const send = server.calls.find((c) => c.url === "/api/chats/s9/send");
    expect(send?.body).toEqual({ text: "Teşekkürler", files: [] });
  });

  it("shows the approval banner without any approve or deny button", async () => {
    server.chats = [
      chat({
        busy: true,
        waitingForApproval: true,
        messages: [{ id: "a1", role: "assistant", text: "Dosyayı silmem gerekiyor." }],
      }),
    ];
    await render();
    expect(container.querySelector(".tp-chat-item .tp-amber")).toBeTruthy();
    await click(container.querySelector(".tp-chat-item") ?? undefined);
    expect(text()).toContain(
      "Yönetici onayı bekleniyor — onaylandığında işlem otomatik devam edecek.",
    );
    const labels = [...container.querySelectorAll("button")].map((b) =>
      `${b.textContent} ${b.getAttribute("aria-label") ?? ""}`.toLowerCase(),
    );
    expect(labels.some((l) => /onayla|reddet|approve|deny|izin ver/.test(l))).toBe(false);
  });

  it("disables the composer once today's quota is used up", async () => {
    server.member = member({ dailyMessageLimit: 5, messagesToday: 5 });
    await render();
    expect(text()).toContain("Bugünkü mesaj sınırınıza ulaştınız");
    expect((container.querySelector("textarea") as HTMLTextAreaElement).disabled).toBe(true);
    expect(button("Gönder")?.disabled).toBe(true);
    expect(button("Dosya ekle")?.disabled).toBe(true);
  });

  it("returns to the login screen when the session is revoked", async () => {
    await render();
    expect(text()).toContain("Ayşe Yılmaz");
    server.signedIn = false;
    // Any API call that meets a 401 signs the page out.
    await act(async () => void (await fetchChats().catch(() => undefined)));
    await flush();
    expect(text()).toContain("Oturumunuz sona erdi");
    expect(container.querySelector("input[name=code]")).toBeTruthy();
  });

  it("tells an outage apart from a signed-out visitor on first load", async () => {
    server.meStatus = 503;
    await render();
    expect(container.querySelector("input[name=code]")).toBeTruthy();
    expect(container.querySelector("[role=alert]")?.textContent).toContain(
      "Irgatos şu anda yanıt vermiyor",
    );
  });

  it("opens a plain login screen for a visitor who is not signed in", async () => {
    server.signedIn = false;
    await render();
    expect(container.querySelector("input[name=code]")).toBeTruthy();
    expect(container.querySelector("[role=alert]")).toBeNull();
  });

  it("lets read-only members chat and explains the badge", async () => {
    server.member = member({ accessLevel: "read_only" });
    await render();
    const badge = [...container.querySelectorAll(".tp-badge")].find((b) =>
      b.textContent?.includes("Salt Okunur"),
    );
    expect(badge?.getAttribute("title")).toContain("değişiklik yapmaz");
    expect((container.querySelector("textarea") as HTMLTextAreaElement).disabled).toBe(false);
  });

  it("shows an error instead of hanging when the workspace fails to load after login", async () => {
    server.signedIn = false;
    server.meStatus = 503;
    await render();
    const input = container.querySelector("input[name=code]") as HTMLInputElement;
    await act(async () => setValue(input, "irg-abcd-efgh-jkmn"));
    await click(button("Giriş Yap"));
    expect(container.querySelector("[role=alert]")?.textContent).toContain(
      "Irgatos şu anda yanıt vermiyor",
    );
    expect(button("Giriş Yap")?.disabled).toBe(false);
    expect(text()).not.toContain("Giriş yapılıyor");
  });

  it("polls while the live stream is down, reconnects, and signs out on a 401", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    try {
      await render();
      expect(sources).toHaveLength(1);
      await act(async () => sources[0].onopen?.(new Event("open")));
      await flush();
      const chatsCalls = () =>
        server.calls.filter((c) => c.url === "/api/chats" && c.method === "GET").length;

      // Live and idle: no polling.
      let before = chatsCalls();
      await act(async () => void vi.advanceTimersByTime(POLL_MS * 2));
      await flush();
      expect(chatsCalls()).toBe(before);

      // A pushed change reloads the list.
      await act(async () => sources[0].onmessage?.({ data: '{"type":"chat"}' } as MessageEvent));
      await flush();
      expect(chatsCalls()).toBe(before + 1);

      // The stream drops twice: one source closes, one retry, polling starts.
      await act(async () => {
        sources[0].onerror?.(new Event("error"));
        sources[0].onerror?.(new Event("error"));
      });
      await flush();
      expect(sources[0].closed).toBe(true);
      expect(text()).toContain("Yeniden bağlanıyor");
      before = chatsCalls();
      await act(async () => void vi.advanceTimersByTime(POLL_MS));
      await flush();
      expect(chatsCalls()).toBeGreaterThan(before);
      // Exactly one reconnect, not one per error.
      expect(sources).toHaveLength(2);

      // The session is revoked: the next drop's /api/me check signs out.
      server.signedIn = false;
      await act(async () => sources[1].onerror?.(new Event("error")));
      await flush();
      expect(text()).toContain("Oturumunuz sona erdi");
      expect(container.querySelector("input[name=code]")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("never holds more than 10 attachments, even when added twice in one tick", async () => {
    await render();
    const area = container.querySelector("textarea") as HTMLTextAreaElement;
    const many = (n: number, tag: string) =>
      Array.from({ length: n }, (_, i) => new File(["x"], `${tag}${i}.txt`));
    const paste = (files: File[]) => {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: { files } });
      area.dispatchEvent(event);
    };
    await act(async () => {
      paste(many(6, "a"));
      paste(many(6, "b"));
    });
    await flush();
    expect(container.querySelectorAll(".tp-composer .tp-chip")).toHaveLength(10);
    expect(text()).toContain("En fazla 10 dosya");
  });
});

describe("safe markdown", () => {
  const html = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));

  it("escapes raw HTML and refuses script links", () => {
    const out = html('<script>alert(1)</script> <img src=x onerror="alert(2)">\n\n[tık](javascript:alert(3))');
    expect(out).not.toContain("<script>");
    expect(out).not.toContain("<img");
    expect(out).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(out).not.toContain('href="javascript');
  });

  it("renders paragraphs, emphasis, lists, code and safe links", () => {
    const out = html(
      "**Kalın** ve *eğik* `kod`\n\n- bir\n- iki\n\n1. ilk\n\n```js\nconst a = '<b>';\n```\n\n[Site](https://example.com) https://irgatos.app/x.",
    );
    expect(out).toContain("<strong>Kalın</strong>");
    expect(out).toContain("<em>eğik</em>");
    expect(out).toContain("<code>kod</code>");
    expect(out).toContain("<ul><li>bir</li><li>iki</li></ul>");
    expect(out).toContain("<ol><li>ilk</li></ol>");
    expect(out).toContain("<pre data-lang=\"js\"><code>const a = &#x27;&lt;b&gt;&#x27;;</code></pre>");
    expect(out).toContain(
      '<a href="https://example.com/" target="_blank" rel="noopener noreferrer">Site</a>',
    );
    expect(out).toContain('href="https://irgatos.app/x"');
  });
});
