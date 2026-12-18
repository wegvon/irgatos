// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { createIrgat, updateIrgat } from "../../irgats/model/irgat";
import type { TeamMember, TeamPortalConfig, TeamPortalStatus } from "../model/teamPortalApi";
import { recordStaffChat, resetStaffChatsForTest, staffChat } from "../model/teamPortalSessionStore";
import { TeamPortalSettings } from "./TeamPortalSettings";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const TOKEN = "eyJsecret-tunnel-token";
let container: HTMLDivElement;
let root: Root;
let config: TeamPortalConfig;
let members: TeamMember[];
let crabId: string;
const clipboard = vi.fn(async (_text: string) => {});

const status = (): TeamPortalStatus => ({
  enabled: true,
  running: true,
  port: 47624,
  localUrl: "http://127.0.0.1:47624/",
  publicUrl: config.publicUrl,
  error: null,
  hasTunnelToken: config.hasTunnelToken,
  tunnelService: "http://127.0.0.1:47624",
  tunnel: { state: "running", error: null, installed: true },
  members: members.length,
  activeSessions: 0,
  openStreams: 0,
});

function member(input: Record<string, unknown>, id = "m1"): TeamMember {
  return {
    id,
    name: "",
    allowedIrgatIds: [],
    accessLevel: "read_only",
    approvalPolicy: "ask_boss",
    dailyMessageLimit: 50,
    expiresAt: null,
    codeHint: "IRG-7K2Q",
    revoked: false,
    createdAt: 1,
    lastSeenAt: null,
    messagesToday: 3,
    messagesTodayDate: new Date().toISOString().slice(0, 10),
    sessionIds: [],
    ...(input as Partial<TeamMember>),
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("navigator", { clipboard: { writeText: clipboard } });
  vi.spyOn(window, "confirm").mockReturnValue(true);
  localStorage.clear();
  resetStaffChatsForTest();
  clipboard.mockClear();
  const crab = createIrgat(["/Users/me/code/shop"]);
  updateIrgat(crab.id, (current) => ({ ...current, name: "Crab" }));
  crabId = crab.id;
  config = {
    enabled: true,
    port: 47624,
    publicUrl: "https://ekip.example.com",
    autoStartTunnel: false,
    hasTunnelToken: false,
  };
  members = [];
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    const a = (args ?? {}) as Record<string, any>;
    switch (command) {
      case "team_portal_status":
        return status();
      case "team_portal_config_get":
        return { ...config };
      case "team_portal_config_save": {
        const { tunnelToken, clearTunnelToken, ...rest } = a.input;
        config = { ...config, ...rest };
        if (tunnelToken) config.hasTunnelToken = true;
        if (clearTunnelToken) config.hasTunnelToken = false;
        return { ...config };
      }
      case "team_portal_members_list":
        return [...members];
      case "team_portal_member_create": {
        const created = member(a.input);
        members = [created];
        return { member: created, code: "IRG-7K2Q-ABCD-EFGH" };
      }
      case "team_portal_member_update":
        members = members.map((m) => (m.id === a.id ? { ...m, ...a.input } : m));
        return members[0];
      case "team_portal_member_rotate_code":
        return { member: members[0], code: "IRG-NEW1-CODE-2222" };
      case "team_portal_member_revoke":
        members = members.map((m) => (m.id === a.id ? { ...m, revoked: true } : m));
        return members[0];
      case "team_portal_member_delete":
        members = members.filter((m) => m.id !== a.id);
        return;
    }
    throw new Error(`Unexpected command ${command}`);
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const button = (name: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === name)!;
const click = (name: string) => act(async () => button(name).click());
const calls = (command: string) =>
  vi.mocked(invoke).mock.calls.filter(([name]) => name === command);

async function render() {
  await act(async () => root.render(createElement(TeamPortalSettings)));
}

async function fill(label: string, value: string) {
  const input = container.querySelector<HTMLInputElement | HTMLSelectElement>(
    `[aria-label="${label}"]`,
  )!;
  await act(async () => {
    const proto = input instanceof HTMLSelectElement ? HTMLSelectElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(proto.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}

it("shows the tunnel status and service address and saves the token without showing it", async () => {
  await render();
  expect(container.querySelector("[data-tunnel-state]")?.textContent).toBe("Çalışıyor");
  expect(container.textContent).toContain("http://127.0.0.1:47624");
  await fill("Genel adres", "https://ekip.turel.se");
  await act(async () => container.querySelector('[aria-label="Genel adres"]')!.parentElement!.querySelector("button")!.click());
  expect(calls("team_portal_config_save").at(-1)?.[1]).toEqual({ input: { publicUrl: "https://ekip.turel.se" } });
  await fill("Tunnel token", TOKEN);
  // The token's own Save is the one beside the token field.
  const tokenSave = container
    .querySelector('[aria-label="Tunnel token"]')!
    .parentElement!.querySelector("button")!;
  await act(async () => tokenSave.click());
  expect(calls("team_portal_config_save").at(-1)?.[1]).toEqual({ input: { tunnelToken: TOKEN } });
  expect(container.querySelector("[data-token-saved]")?.textContent).toBe("Kayıtlı");
  expect(container.innerHTML).not.toContain(TOKEN);
  await click("Sil");
  expect(calls("team_portal_config_save").at(-1)?.[1]).toEqual({ input: { clearTunnelToken: true } });
});

it("adds a staff member and shows the one-time code with copy actions", async () => {
  await render();
  await click("Personel ekle");
  await fill("Ad", "Ahmet");
  await act(async () => {
    container.querySelector<HTMLInputElement>("[data-staff-form] input[type=checkbox]")!.click();
  });
  await fill("Erişim seviyesi", "standard");
  await fill("Riskli onaylar", "auto_deny");
  await click("Ekle");
  expect(calls("team_portal_member_create")[0]?.[1]).toEqual({
    input: {
      name: "Ahmet",
      allowedIrgatIds: [crabId],
      accessLevel: "standard",
      approvalPolicy: "auto_deny",
      dailyMessageLimit: 50,
      expiresAt: null,
    },
  });
  expect(container.querySelector("[data-code]")?.textContent).toBe("IRG-7K2Q-ABCD-EFGH");
  await click("Kodu kopyala");
  expect(clipboard).toHaveBeenLastCalledWith("IRG-7K2Q-ABCD-EFGH");
  await click("Bağlantı + kodu kopyala");
  expect(clipboard).toHaveBeenLastCalledWith("https://ekip.example.com/\nErişim kodu: IRG-7K2Q-ABCD-EFGH");
  const row = container.querySelector("[data-staff-member=m1]")!;
  expect(row.textContent).toContain("Crab");
  expect(row.textContent).toContain("Standart İşler");
  expect(row.textContent).toContain("Otomatik Reddet");
  expect(row.querySelector("[data-usage]")?.textContent).toBe("3 / 50 bugün");
  expect(row.textContent).toContain("IRG-7K2Q…");
  await click("Tamam");
  expect(container.querySelector("[data-code]")).toBeNull();
});

it("edits, rotates, revokes and deletes a member, and staff chats follow the edit", async () => {
  members = [
    member({
      name: "Ahmet",
      allowedIrgatIds: [crabId],
      accessLevel: "read_only",
      approvalPolicy: "ask_boss",
      dailyMessageLimit: 50,
      expiresAt: null,
    }),
  ];
  recordStaffChat("c1", {
    memberId: "m1",
    memberName: "Ahmet",
    irgatId: crabId,
    accessLevel: "read_only",
    approvalPolicy: "ask_boss",
    createdAt: 1,
  });
  await render();
  await click("Düzenle");
  await fill("Ad", "Ahmet Y");
  await fill("Riskli onaylar", "auto_deny");
  await act(async () => container.querySelector<HTMLButtonElement>("[data-staff-form] button[type=submit]")!.click());
  expect(calls("team_portal_member_update")[0]?.[1]).toMatchObject({
    id: "m1",
    input: { name: "Ahmet Y", approvalPolicy: "auto_deny" },
  });
  expect(staffChat("c1")).toMatchObject({ memberName: "Ahmet Y", approvalPolicy: "auto_deny" });
  await click("Yeni kod");
  expect(container.querySelector("[data-code]")?.textContent).toBe("IRG-NEW1-CODE-2222");
  await click("İptal et");
  expect(calls("team_portal_member_revoke")).toHaveLength(1);
  expect(container.textContent).toContain("İptal edildi");
  const del = container.querySelector("[data-staff-member=m1]")!.querySelectorAll("button");
  await act(async () => [...del].find((b) => b.textContent === "Sil")!.click());
  expect(calls("team_portal_member_delete")[0]?.[1]).toEqual({ id: "m1" });
  expect(container.querySelector("[data-staff-member]")).toBeNull();
});
