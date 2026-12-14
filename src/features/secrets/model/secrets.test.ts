import { invoke } from "@tauri-apps/api/core";
import { describe, expect, it, vi } from "vitest";
import type { Block } from "../../sessions/model/session";
import {
  answerSecretApproval,
  matchesSecret,
  pendingSecretApproval,
  sanitizeSecretApproval,
  secretApprovalBlock,
  secretApprovalPrompt,
  isProgramApproval,
  isCommandApproval,
  settledSecretApprovals,
  pendingSecretRequest,
  sanitizeSecretRequest,
  secretAnswerPrompt,
  secretRequestBlock,
  secretScopeLabel,
  secretsContext,
  settleSecretApproval,
  SECRET_APPROVED_EVENT,
  type SecretApproval,
} from "./secrets";
import { runsAnyScript } from "./interpreters";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));

const event = {
  sessionId: "chat-1",
  requestId: "abc",
  name: "STRIPE_KEY",
  label: "Stripe key",
  description: "To list charges",
  hosts: ["api.stripe.com"],
  allowIn: ["header"],
  purpose: null,
  once: false,
};

describe("secret requests", () => {
  it("puts a pending card in the chat with names and limits only", () => {
    const block = secretRequestBlock(event)!;
    expect(block.role).toBe("system");
    expect(block.secretRequest).toMatchObject({
      name: "STRIPE_KEY",
      sessionId: "chat-1",
      hosts: ["api.stripe.com"],
      state: "pending",
    });
    expect(pendingSecretRequest([block], "STRIPE_KEY")).toBe(block);
    expect(pendingSecretRequest([block], "OTHER")).toBeUndefined();
  });

  it("drops anything that could carry a value or is malformed", () => {
    const saved = sanitizeSecretRequest({
      ...event,
      state: "saved",
      persistent: true,
      expiresAt: null,
      value: "sk_test_FAKE",
    });
    expect(saved).not.toHaveProperty("value");
    expect(JSON.stringify(saved)).not.toContain("sk_test_FAKE");
    expect(sanitizeSecretRequest({ ...event, name: "bad name" })).toBeUndefined();
    expect(sanitizeSecretRequest({ ...event, hosts: [] })).toBeUndefined();
    expect(sanitizeSecretRequest({ ...event, sessionId: 1 })).toBeUndefined();
    expect(
      sanitizeSecretRequest({ ...event, allowIn: ["header", "shell"] })?.allowIn,
    ).toEqual(["header"]);
  });

  it("tells the agent how to use the placeholder, or that the user declined", () => {
    const request = sanitizeSecretRequest({ ...event, state: "saved", once: true })!;
    const prompt = secretAnswerPrompt(request);
    expect(prompt).toContain("{{secret:STRIPE_KEY}}");
    expect(prompt).toContain("secrets.http");
    expect(prompt).toContain("api.stripe.com");
    expect(prompt).toContain("usable once");
    expect(secretAnswerPrompt({ ...request, state: "declined" })).toContain("declined");
  });

  it("teaches every chat to ask instead of asking for a paste", () => {
    const hint = secretsContext("/Applications/Irgatos.app/Contents/MacOS/irgat app");
    expect(hint).toContain("never ask the user to paste");
    expect(hint).toContain("secrets.request");
  });

  it("labels scope and time left", () => {
    expect(secretScopeLabel({ sessionId: null, expiresAt: null })).toBe("Saved for all chats");
    expect(
      secretScopeLabel({ sessionId: "s", expiresAt: 10 * 3_600_000 }, 0),
    ).toBe("This chat · 10 h left");
  });
});

describe("vault approvals and search", () => {
  const event = {
    requestId: "r1",
    sessionId: "chat-1",
    secretId: "abc",
    name: "GH_TOKEN",
    label: "GitHub token",
    kind: "key" as const,
    action: "secrets.http",
    method: "GET",
    target: "api.github.com",
  };

  it("builds an approval card and keeps only known fields", () => {
    const block = secretApprovalBlock(event)!;
    expect(block.secretApproval).toEqual({ ...event, state: "pending" });
    expect(sanitizeSecretApproval({ ...event, value: "x", state: "chat" })).toEqual({
      ...event,
      state: "chat",
    });
    expect(sanitizeSecretApproval({ ...event, name: "bad name" })).toBeUndefined();
    expect(pendingSecretApproval([block], "abc", block.secretApproval!)).toBe(block);
  });

  it("tells the agent to retry or carry on without it", () => {
    const approval = { ...event, state: "once" as const };
    expect(secretApprovalPrompt([approval])).toMatch(/allowed GH_TOKEN for one use.*Retry/);
    expect(secretApprovalPrompt([{ ...approval, state: "chat" }])).toMatch(/rest of this chat/);
    expect(secretApprovalPrompt([{ ...approval, state: "deny" }])).toMatch(/Do not retry/);
  });

  it("asks before a Cloudflare command and names it to the agent", () => {
    const command = sanitizeSecretApproval({
      ...event,
      secretId: "tool-1",
      name: "wrangler",
      label: "Cloudflare (wrangler)",
      action: "tools.run",
      method: "",
      target: "wrangler deploy --env production",
      callId: "tool-1",
      state: "once",
    })!;
    expect(isCommandApproval(command)).toBe(true);
    expect(isCommandApproval(event)).toBe(false);
    expect(secretApprovalPrompt([command])).toMatch(/allowed `wrangler deploy --env production` once.*Retry the same tools.run/);
    expect(secretApprovalPrompt([{ ...command, state: "chat" }])).toMatch(/every wrangler change/);
    expect(secretApprovalPrompt([{ ...command, state: "deny" }])).toMatch(/did not allow `wrangler deploy/);
    const long = "wrangler " + "x".repeat(500);
    expect(sanitizeSecretApproval({ ...command, target: long })!.target).toBe(long);
  });

  it("asks to hand a value to a new program, and never keeps a bad name", () => {
    const card = sanitizeSecretApproval({
      ...event,
      name: "HAWK_SUDO",
      label: "Hawk sudo",
      action: "secrets.run",
      method: "+program",
      target: "ssh hawk sudo -S poweroff <<< {{secret:HAWK_SUDO}}",
      program: "ssh",
      interpreter: false,
      state: "always",
    })!;
    expect(isProgramApproval(card)).toBe(true);
    expect(isProgramApproval(event)).toBe(false);
    expect(card.state).toBe("always");
    expect(secretApprovalPrompt([card])).toMatch(/allowed ssh to get HAWK_SUDO from now on.*Retry the same secrets.run/);
    expect(secretApprovalPrompt([{ ...card, state: "once" }])).toMatch(/one run/);
    expect(secretApprovalPrompt([{ ...card, state: "deny" }])).toMatch(/did not allow giving HAWK_SUDO to ssh/);
    expect(sanitizeSecretApproval({ ...card, program: "/bin/sh" })!.program).toBeUndefined();
    expect(sanitizeSecretApproval({ ...card, program: "bash", interpreter: true })!.interpreter).toBe(true);
  });

  it("answers the cards of one call once, after the last", () => {
    const card = (id: string, state: "pending" | "once" | "deny", callId = "c1") =>
      ({
        id,
        role: "system",
        text: "",
        secretApproval: { ...event, secretId: id, name: id.toUpperCase(), callId, state },
      }) as Block;
    const first = card("a", "once");
    const open = [first, card("b", "pending"), card("x", "pending", "c2")];
    expect(settledSecretApprovals(open, first.secretApproval!)).toBeUndefined();
    const done = [first, card("b", "deny"), card("x", "pending", "c2")];
    const settled = settledSecretApprovals(done, first.secretApproval!)!;
    expect(settled.map((item) => item.name)).toEqual(["A", "B"]);
    expect(secretApprovalPrompt(settled)).toMatch(/did not allow B/);
  });

  it("finds entries by label, username or host", () => {
    const meta = {
      id: "1",
      name: "GITHUB_LOGIN",
      label: "GitHub login",
      description: "",
      sessionId: null,
      hosts: ["github.com"],
      allowIn: ["header"],
      purpose: null,
      maxUses: null,
      uses: 0,
      createdAt: 0,
      expiresAt: null,
      kind: "login" as const,
      username: "wegvon",
      policy: "ask" as const,
      updatedAt: 0,
      commands: ["gh"],
    };
    expect(matchesSecret(meta, "")).toBe(true);
    expect(matchesSecret(meta, "github wegvon")).toBe(true);
    expect(matchesSecret(meta, "stripe")).toBe(false);
    expect(matchesSecret(meta, "gh")).toBe(true);
  });
});

describe("answerSecretApproval", () => {
  it("hands back the card's request id, which names the action it allowed", async () => {
    const card = {
      requestId: "0a1b2c3d" + "e".repeat(48),
      secretId: "s1",
      sessionId: "chat-1",
      action: "secrets.run",
      program: "ssh",
    };
    await answerSecretApproval(card, "once");
    expect(invoke).toHaveBeenCalledWith("secrets_approve", {
      input: { secretId: "s1", sessionId: "chat-1", requestId: card.requestId, answer: "once", program: "ssh" },
    });
  });

  it("names the call, so a deny takes back the call's other one-use yes", async () => {
    const card = { requestId: "r1", secretId: "s2", sessionId: "chat-1", action: "secrets.http", callId: "call-9" };
    await answerSecretApproval(card, "deny");
    expect(invoke).toHaveBeenCalledWith("secrets_approve", {
      input: { secretId: "s2", sessionId: "chat-1", requestId: "r1", answer: "deny", callId: "call-9" },
    });
  });
});

describe("settleSecretApproval", () => {
  it("closes an expired card as denied instead of leaving it open", async () => {
    const seen: string[] = [];
    vi.stubGlobal("window", new EventTarget());
    window.addEventListener(SECRET_APPROVED_EVENT, (e) =>
      seen.push((e as CustomEvent).detail.approval.state),
    );
    vi.mocked(invoke).mockRejectedValueOnce(
      "This approval card has expired (it is from an earlier version of Irgatos).",
    );
    const card = { ...event, secretId: "s1", requestId: "old" } as unknown as SecretApproval;
    await expect(settleSecretApproval("b1", card, "once")).rejects.toMatch("expired");
    expect(seen).toEqual(["deny"]);
    vi.mocked(invoke).mockRejectedValueOnce("Keychain busy");
    await expect(settleSecretApproval("b1", card, "once")).rejects.toMatch("busy");
    expect(seen).toEqual(["deny"]);
    vi.unstubAllGlobals();
  });
});

describe("stale cards", () => {
  const ask = (requestId: string, target: string) => ({
    sessionId: "chat-1",
    requestId,
    secretId: "vault-1",
    name: "GH_TOKEN",
    label: "GitHub",
    kind: "key" as const,
    action: "secrets.http",
    method: "GET",
    target,
  });

  it("reuses an open card for the same action, not one for another", () => {
    const first = secretApprovalBlock(ask("r1", "api.github.com/user"))!;
    const blocks = [first];
    // The same request again: the open card stands for it.
    const again = secretApprovalBlock(ask("r2", "api.github.com/user"))!;
    expect(pendingSecretApproval(blocks, "vault-1", again.secretApproval!)).toBe(first);
    // Another request: the open card is stale and the new one is not dropped.
    const other = secretApprovalBlock(ask("r3", "api.github.com/repos"))!;
    expect(pendingSecretApproval(blocks, "vault-1", other.secretApproval!)).toBeUndefined();
  });

  it("keeps what the chat-wide yes covers, and offers always only for real programs", () => {
    const card = sanitizeSecretApproval({ ...ask("r8", "box"), chatScope: "`ssh box …` with any further arguments" });
    expect(card?.chatScope).toContain("ssh box");
    expect(runsAnyScript("BASH")).toBe(true);
    expect(runsAnyScript("ssh")).toBe(false);
  });

  it("matches a repeated request by name in any case", () => {
    const block = secretRequestBlock(event)!;
    expect(pendingSecretRequest([block], "stripe_key")).toBe(block);
  });
});

describe("secretNameFrom", () => {
  it("turns a label into the name agents use", async () => {
    const { secretNameFrom } = await import("../ui/SecretsSettings");
    expect(secretNameFrom("GitHub token")).toBe("GITHUB_TOKEN");
    expect(secretNameFrom("Şirket şifresi ı")).toBe("SIRKET_SIFRESI_I");
    expect(secretNameFrom("1password key")).toBe("_1PASSWORD_KEY");
  });
});
