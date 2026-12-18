import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  chatErrorText,
  createChat,
  fetchChat,
  fetchChats,
  formatCode,
  login,
  loginErrorText,
  logout,
  MAX_FILE_BYTES,
  onSignedOut,
  sendMessage,
  uploadFile,
} from "./client";

function reply(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function mockFetch(response: Response | (() => Response)) {
  const fetch = vi.fn(async () =>
    typeof response === "function" ? response() : response.clone(),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

const sent = (fetch: ReturnType<typeof mockFetch>, n = 0) => {
  const [url, init] = fetch.mock.calls[n] as unknown as [string, RequestInit];
  return { url, init, body: typeof init.body === "string" ? JSON.parse(init.body) : init.body };
};

afterEach(() => void vi.unstubAllGlobals());

describe("team portal client", () => {
  it("logs in and out with JSON posts", async () => {
    const fetch = mockFetch(reply(200, { ok: true, result: { name: "Ayşe" } }));
    await expect(login("irg-abcd")).resolves.toEqual({ name: "Ayşe" });
    const call = sent(fetch);
    expect(call.url).toBe("/api/login");
    expect(call.init.method).toBe("POST");
    expect(call.init.credentials).toBe("same-origin");
    expect(call.body).toEqual({ code: "irg-abcd" });

    mockFetch(reply(200, { ok: true, result: {} }));
    await expect(logout()).resolves.toEqual({});
  });

  it("does not sign out on a wrong login code, but does on a 401 elsewhere", async () => {
    const signedOut = vi.fn();
    const off = onSignedOut(signedOut);
    mockFetch(reply(401, { ok: false, error: "That access code is not valid." }));
    const failure = await login("x").catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).status).toBe(401);
    expect(loginErrorText(failure)).toContain("geçerli değil");
    expect(signedOut).not.toHaveBeenCalled();

    mockFetch(reply(401, { ok: false, error: "Sign in with your access code." }));
    await expect(fetchChats()).rejects.toBeInstanceOf(ApiError);
    expect(signedOut).toHaveBeenCalledTimes(1);
    off();
  });

  it("maps 429 with Retry-After to a countdown and 403 to an expired code", async () => {
    mockFetch(reply(429, { ok: false, error: "Too many attempts." }, { "Retry-After": "42" }));
    const failure = (await login("x").catch((e: unknown) => e)) as ApiError;
    expect(failure.status).toBe(429);
    expect(failure.retryAfter).toBe(42);
    expect(loginErrorText(failure)).toContain("Çok fazla deneme");
    expect(loginErrorText(new ApiError("x", 403))).toContain("süresi dolmuş");
    // A send's 429 without Retry-After is the daily limit.
    expect(chatErrorText(new ApiError("limit", 429))).toContain("mesaj sınırınıza");
    expect(chatErrorText(new ApiError("busy", 429, 1))).toContain("meşgul");
    // Server text is English: the page never shows it.
    const down = new ApiError("Irgatos is not answering right now.", 503);
    expect(chatErrorText(down)).toContain("yanıt vermiyor");
    expect(loginErrorText(down)).toContain("yanıt vermiyor");
    expect(chatErrorText(new ApiError("Some English error", 500))).not.toContain("English");
  });

  it("reports an unreachable server as status 0", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("offline"))));
    const failure = (await fetchChats().catch((e: unknown) => e)) as ApiError;
    expect(failure.status).toBe(0);
    expect(loginErrorText(failure)).toContain("ulaşılamıyor");
  });

  it("creates, reads and sends to chats", async () => {
    const summary = {
      id: "s1",
      irgatId: "i1",
      irgatName: "Muhasebe",
      title: "Fatura",
      updatedAt: 1,
      busy: true,
      waitingForApproval: false,
    };
    let fetch = mockFetch(reply(200, { ok: true, result: { sessionId: "s1", chat: summary } }));
    await createChat({ irgatId: "i1", text: "Merhaba", files: ["u1"] });
    expect(sent(fetch).url).toBe("/api/chats");
    expect(sent(fetch).body).toEqual({ irgatId: "i1", text: "Merhaba", files: ["u1"] });

    fetch = mockFetch(reply(200, { ok: true, result: { chats: [summary] } }));
    await expect(fetchChats()).resolves.toEqual([summary]);

    fetch = mockFetch(reply(200, { ok: true, result: { chat: { ...summary, messages: [] } } }));
    await expect(fetchChat("s1")).resolves.toMatchObject({ id: "s1", messages: [] });
    expect(sent(fetch).url).toBe("/api/chats/s1");
    expect(sent(fetch).init.method).toBeUndefined();

    fetch = mockFetch(reply(200, { ok: true, result: { sent: true } }));
    await sendMessage("s1", "Devam", ["u2"]);
    expect(sent(fetch).url).toBe("/api/chats/s1/send");
    expect(sent(fetch).body).toEqual({ text: "Devam", files: ["u2"] });
  });

  it("uploads the raw file with an encoded X-File-Name", async () => {
    const result = { uploadId: "a".repeat(32), name: "rapor şubat.pdf", mime: "application/pdf", size: 3 };
    const fetch = mockFetch(reply(200, { ok: true, result }));
    const file = new File(["abc"], "rapor şubat.pdf", { type: "application/pdf" });
    await expect(uploadFile(file)).resolves.toEqual(result);
    const call = sent(fetch);
    expect(call.url).toBe("/api/upload");
    expect(call.init.method).toBe("POST");
    expect(call.init.body).toBe(file);
    const headers = call.init.headers as Record<string, string>;
    expect(headers["X-File-Name"]).toBe("rapor%20%C5%9Fubat.pdf");
    expect(headers["Content-Type"]).toBe("application/pdf");
  });

  it("refuses an oversized file before uploading", async () => {
    const fetch = mockFetch(reply(200, { ok: true, result: {} }));
    const big = new File(["x"], "big.mov");
    Object.defineProperty(big, "size", { value: MAX_FILE_BYTES + 1 });
    const failure = (await uploadFile(big).catch((e: unknown) => e)) as ApiError;
    expect(failure.status).toBe(413);
    expect(chatErrorText(failure)).toContain("10 MB");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("formats access codes however they were typed", () => {
    expect(formatCode("irg abcd efgh jkmn")).toBe("IRG-ABCD-EFGH-JKMN");
    expect(formatCode("abcd-efgh-jkmn")).toBe("IRG-ABCD-EFGH-JKMN");
    expect(formatCode("ir")).toBe("IR");
    expect(formatCode("abcdefghjkmnpq")).toBe("IRG-ABCD-EFGH-JKMN");
    expect(formatCode("  ")).toBe("");
  });
});
