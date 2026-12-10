// @vitest-environment happy-dom
import { afterEach, beforeEach, it, expect, vi } from "vitest";

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());

it("shows each Irgat's most pressing chat, not only its main one", async () => {
  const { createIrgat, saveIrgatSessionId, updateIrgat } = await import("./irgat");
  const { floatingIrgatRoster } = await import("./floatingIrgat");
  const { newSession } = await import("../../sessions/model/session");
  const irgat = createIrgat();
  saveIrgatSessionId(irgat.id, "main");
  updateIrgat(irgat.id, (entry) => ({ ...entry, childSessionIds: ["coolify"] }));
  const main = { ...newSession("claude", "~"), id: "main" };
  const child = { ...newSession("claude", "~"), id: "coolify", busy: true };
  const entry = floatingIrgatRoster(true, [main, child]).find(
    (item) => item.id === irgat.id,
  );
  expect(entry).toMatchObject({ sessionId: "coolify", status: "working" });
  const idle = floatingIrgatRoster(true, [main]).find(
    (item) => item.id === irgat.id,
  );
  expect(idle?.sessionId).toBe("main");
});
