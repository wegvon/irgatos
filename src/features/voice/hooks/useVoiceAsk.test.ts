// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CaptureHandlers,
  CaptureOptions,
  VoiceStatus,
} from "../../../platform/tauri/voice";
import type { VoiceAsk } from "../model/voiceAsk";

const voice = vi.hoisted(() => ({
  status: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  cancel: vi.fn(),
  speak: vi.fn(),
}));

vi.mock("../../../platform/tauri/voice", () => ({
  voiceStatus: voice.status,
  requestVoiceAccess: voice.status,
  startCapture: voice.start,
  speak: voice.speak,
  summarizeReply: async () => null,
  suggestNextPrompt: async () => null,
  systemVoices: async () => [],
  openVoicePrivacySettings: vi.fn(),
  saveTranscriptionKey: vi.fn(),
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }),
}));

import { Composer } from "../../sessions/ui/Composer";
import { IrgatComposer } from "../../irgats/ui/IrgatComposer";
import { setComposerDraft } from "../../sessions/model/draftCache";
import { resetVoiceSupportForTests } from "./useVoiceSupport";
import { saveVoiceSettings } from "../model/voiceSettings";

const GRANTED: VoiceStatus = {
  supported: true,
  microphone: "granted",
  speech: "granted",
  onDevice: true,
  languageAvailable: true,
  locale: "tr-TR",
  cloudKey: false,
};

let container: HTMLDivElement;
let root: Root;
let captures: { options: CaptureOptions; handlers: CaptureHandlers }[];

async function flush(times = 3) {
  for (let i = 0; i < times; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
}

async function render(busy: boolean, ask: VoiceAsk | null, onSubmit = vi.fn()) {
  await act(async () =>
    root.render(
      createElement(Composer, {
        focused: true,
        harness: "claude",
        model: "",
        runtimeMode: "supervised",
        executionCwd: "~",
        hideTopBar: true,
        hotkeys: true,
        busy,
        voiceAsk: ask,
        onFocus: vi.fn(),
        onCwdChange: vi.fn(),
        onModelChange: vi.fn(),
        onRuntimeModeChange: vi.fn(),
        onSubmit,
      }),
    ),
  );
  await flush();
}

function voiceModeShortcut() {
  window.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "l",
      code: "KeyL",
      metaKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  resetVoiceSupportForTests();
  captures = [];
  voice.status.mockReset().mockResolvedValue(GRANTED);
  voice.stop.mockReset();
  voice.cancel.mockReset();
  voice.speak
    .mockReset()
    .mockImplementation(async () => ({ stop: vi.fn(), done: Promise.resolve() }));
  voice.start
    .mockReset()
    .mockImplementation(async (options: CaptureOptions, handlers: CaptureHandlers) => {
      captures.push({ options, handlers });
      return { id: `capture-${captures.length}`, stop: voice.stop, cancel: voice.cancel };
    });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("voice mode and what the agent waits on", () => {
  it("only waits while the agent works and asks nothing", async () => {
    await render(true, null);
    await act(async () => voiceModeShortcut());
    await flush();
    expect(voice.speak).not.toHaveBeenCalled();
    expect(voice.start).not.toHaveBeenCalled();
  });

  it("reads the question while the agent waits, then listens", async () => {
    const ask: VoiceAsk = { id: "q1", text: "Asistan soruyor: hangisi?", answer: vi.fn(() => null) };
    await render(true, ask);
    await act(async () => voiceModeShortcut());
    await flush(6);
    expect(voice.speak).toHaveBeenCalledWith("Asistan soruyor: hangisi?", expect.anything());
    expect(voice.start).toHaveBeenCalledOnce();
  });

  it("gives what was heard to the question instead of sending it", async () => {
    const answer = vi.fn(() => null);
    const onSubmit = vi.fn();
    const ask: VoiceAsk = { id: "q1", text: "Onay?", answer };
    await render(true, ask, onSubmit);
    await act(async () => voiceModeShortcut());
    await flush(6);
    const capture = captures[captures.length - 1];
    await act(async () => capture.handlers.onPartial?.("evet"));
    const textarea = container.querySelector("textarea")!;
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    await act(async () => capture.handlers.onFinal("evet"));
    await flush();
    expect(answer).toHaveBeenCalledWith("evet");
    expect(onSubmit).not.toHaveBeenCalled();
    expect(textarea.value).toBe("");
  });

  it("marks a message said in voice mode as one to read aloud", async () => {
    saveVoiceSettings({ conversationPauseMs: 800 });
    const onSubmit = vi.fn(() => true);
    setComposerDraft("voice-asistan", "");
    await act(async () =>
      root.render(
        createElement(IrgatComposer, {
          sessionId: "voice-asistan",
          name: "Asistan",
          hotkeys: true,
          controls: null,
          onSubmit,
        }),
      ),
    );
    await flush();
    await act(async () => voiceModeShortcut());
    await flush(6);
    const capture = captures[captures.length - 1];
    await act(async () => capture.handlers.onPartial?.("merhaba"));
    // The pause after the words ends the turn, as when talking.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    });
    expect(voice.stop).toHaveBeenCalled();
    await act(async () => capture.handlers.onFinal("merhaba"));
    await flush();
    expect(onSubmit).toHaveBeenCalledWith("merhaba", [], { readAloud: true });
  });
});
