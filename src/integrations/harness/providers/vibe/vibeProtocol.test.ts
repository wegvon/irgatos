import { describe, expect, it } from "vitest";
import {
  modelsFromVibeSession,
  vibeAutomaticOption,
  vibeAvailableModes,
  vibeConfigValue,
  vibeCurrentMode,
  vibeDecisionOption,
  vibeModeId,
  vibeStderrAuthError,
  vibeStartupError,
} from "./vibeProtocol";

// Trimmed from a real `vibe-acp` 3.1.0 session/new reply.
const SESSION_NEW = {
  sessionId: "12522f14-c4dc-64c9-25c2-e80f2b8de104",
  modes: {
    currentModeId: "accept-edits",
    availableModes: [
      { id: "ask", name: "Ask" },
      { id: "accept-edits", name: "Accept Edits" },
      { id: "auto-approve", name: "Auto Approve" },
    ],
  },
  configOptions: [
    {
      id: "mode",
      currentValue: "accept-edits",
      type: "select",
      options: [
        { value: "ask", name: "Ask" },
        { value: "accept-edits", name: "Accept Edits" },
        { value: "auto-approve", name: "Auto Approve" },
      ],
    },
    {
      id: "model",
      currentValue: "devstral-2",
      type: "select",
      options: [
        { value: "mistral-medium-3.5", name: "Mistral Medium 3.5" },
        { value: "devstral-2", name: "Devstral 2" },
      ],
    },
    {
      id: "thinking",
      currentValue: "high",
      type: "select",
      options: [
        { value: "off", name: "Off" },
        { value: "high", name: "High" },
      ],
    },
  ],
};

const OPTIONS = [
  "allow_once",
  "allow_always",
  "allow_always_permanent",
  "reject_once",
];

describe("vibe protocol", () => {
  it("reads the session's modes and config", () => {
    expect(vibeAvailableModes(SESSION_NEW)).toEqual([
      "ask",
      "accept-edits",
      "auto-approve",
    ]);
    expect(vibeCurrentMode(SESSION_NEW)).toBe("accept-edits");
    expect(vibeConfigValue(SESSION_NEW, "model")).toBe("devstral-2");
    expect(vibeConfigValue(SESSION_NEW, "missing")).toBeUndefined();
  });

  it("lists configured models with the active one first", () => {
    expect(modelsFromVibeSession(SESSION_NEW)).toEqual([
      { id: "vibe:devstral-2", harness: "vibe", name: "Devstral 2", nativeId: "devstral-2" },
      {
        id: "vibe:mistral-medium-3.5",
        harness: "vibe",
        name: "Mistral Medium 3.5",
        nativeId: "mistral-medium-3.5",
      },
    ]);
    expect(modelsFromVibeSession({})).toEqual([]);
  });

  it("maps Irgatos access levels to Vibe agents", () => {
    expect(vibeModeId("supervised")).toBe("ask");
    expect(vibeModeId("auto-accept-edits")).toBe("accept-edits");
    expect(vibeModeId("full-access")).toBe("auto-approve");
    expect(vibeModeId("full-access", true)).toBe("ask");
  });

  it("asks the user for commands in edit mode, even when the kind is unknown", () => {
    const base = { runtimeMode: "auto-accept-edits" as const, planning: false, optionIds: OPTIONS };
    expect(vibeAutomaticOption({ ...base, kind: "edit" })).toEqual({ optionId: "allow_once" });
    expect(vibeAutomaticOption({ ...base, kind: "execute" })).toBeNull();
    expect(vibeAutomaticOption({ ...base, kind: undefined })).toBeNull();
  });

  it("always asks when supervised and never asks with full access", () => {
    expect(
      vibeAutomaticOption({ runtimeMode: "supervised", planning: false, kind: "edit", optionIds: OPTIONS }),
    ).toBeNull();
    expect(
      vibeAutomaticOption({ runtimeMode: "full-access", planning: false, kind: "execute", optionIds: OPTIONS }),
    ).toEqual({ optionId: "allow_once" });
  });

  it("only lets planning read", () => {
    const plan = { runtimeMode: "full-access" as const, planning: true, optionIds: OPTIONS };
    expect(vibeAutomaticOption({ ...plan, kind: "read" })).toEqual({ optionId: "allow_once" });
    expect(vibeAutomaticOption({ ...plan, kind: "edit" })).toEqual({ optionId: "reject_once" });
    expect(vibeAutomaticOption({ ...plan, kind: undefined })).toEqual({ optionId: "reject_once" });
  });

  it("never answers a message to other people itself, in any mode", () => {
    for (const runtimeMode of ["supervised", "auto-accept-edits", "full-access"] as const)
      for (const planning of [false, true])
        for (const command of [
          "gog gmail send --to a@example.com",
          "gog gmail drafts send --to a@example.com",
          "env -u GOG_GMAIL_NO_SEND gog gmail send --to a@example.com",
          "/usr/sbin/sendmail -t < mail.txt",
          "python3 -c 'import smtplib'",
        ])
          expect(
            vibeAutomaticOption({ runtimeMode, planning, kind: "execute", command, optionIds: OPTIONS }),
            `${runtimeMode} ${command}`,
          ).toBeNull();
    // Everything else keeps the answer its mode gives.
    expect(
      vibeAutomaticOption({
        runtimeMode: "full-access",
        planning: false,
        kind: "execute",
        command: "gog gmail search fatura",
        optionIds: OPTIONS,
      }),
    ).toEqual({ optionId: "allow_once" });
  });

  it("answers a user decision with Vibe's option ids", () => {
    expect(vibeDecisionOption("allow", OPTIONS)).toBe("allow_once");
    expect(vibeDecisionOption("deny", OPTIONS)).toBe("reject_once");
  });

  it("reads opaque option ids by kind and can allow for good", () => {
    const ids = ["o1", "o2", "o3"];
    const kinds = { o1: "allow_once", o2: "allow_always", o3: "reject_once" };
    expect(vibeDecisionOption("allow", ids, kinds)).toBe("o1");
    expect(vibeDecisionOption("allow", ids, kinds, true)).toBe("o2");
    expect(vibeDecisionOption("deny", ids, kinds)).toBe("o3");
  });

  it("auto lets reads and edits through and still asks for commands", () => {
    const base = { runtimeMode: "auto" as const, planning: false, optionIds: OPTIONS };
    expect(vibeAutomaticOption({ ...base, kind: "read" })).toEqual({ optionId: "allow_once" });
    expect(vibeAutomaticOption({ ...base, kind: "edit" })).toEqual({ optionId: "allow_once" });
    expect(vibeAutomaticOption({ ...base, kind: "execute" })).toBeNull();
  });

  it("does not take a search for a mail word as a send", () => {
    expect(
      vibeAutomaticOption({
        runtimeMode: "full-access",
        planning: false,
        kind: "execute",
        command: "rg smtplib src",
        optionIds: OPTIONS,
      }),
    ).toEqual({ optionId: "allow_once" });
  });

  it("surfaces only real sign-in failures from stderr", () => {
    expect(
      vibeStderrAuthError("WARNING:urllib3.connectionpool:Retrying after connection broken"),
    ).toBeNull();
    expect(vibeStderrAuthError("ERROR: Invalid API key")).toContain("vibe --setup");
    expect(vibeStartupError(new Error("401 Unauthorized")).message).toContain("vibe --setup");
    expect(vibeStartupError(new Error("boom")).message).toBe("Mistral Vibe did not start. boom");
  });
});
