import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { SecondaryButton } from "../../../../shared/ui/SecondaryButton";
import { MOD, SHIFT } from "../../../../platform/tauri/platform";
import { keybindingShortcutLabel } from "../../model/settings";
import {
  openVoicePrivacySettings,
  requestVoiceAccess,
  saveTranscriptionKey,
  speak,
  type SpeechHandle,
  voiceStatus,
  type SpeechProvider,
  type VoiceEngine,
  type VoiceStatus,
} from "../../../../platform/tauri/voice";
import {
  DEFAULT_CLOUD_ENDPOINT,
  DEFAULT_CLOUD_MODEL,
  loadVoiceSettings,
  saveVoiceSettings,
  subscribeVoiceSettings,
  CONVERSATION_PAUSES,
  SPEECH_PROVIDERS,
  VOICE_LANGUAGES,
} from "../../../voice/model/voiceSettings";
import { Group, Row, Segmented, Select, Toggle } from "./primitives";
import { LiveVoiceGroup } from "./LiveVoiceGroup";
import { ZonosVoiceSettings } from "../../../voice/ui/ZonosVoiceSettings";

export function voiceAccessLabel(
  status: VoiceStatus,
  engine: VoiceEngine,
): string {
  const needed =
    engine === "apple"
      ? [status.microphone, status.speech]
      : [status.microphone];
  if (needed.includes("denied")) return "Blocked";
  if (needed.includes("prompt")) return "Not asked yet";
  return "Allowed";
}

export function VoicePage() {
  const voice = useSyncExternalStore(
    subscribeVoiceSettings,
    loadVoiceSettings,
    loadVoiceSettings,
  );
  const [status, setStatus] = useState<VoiceStatus | null>(null);
  const [endpoint, setEndpoint] = useState(voice.cloudEndpoint);
  const [model, setModel] = useState(voice.cloudModel);
  const [key, setKey] = useState("");
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  // The speech preview fails on its own, apart from the transcription key.
  const [speechError, setSpeechError] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const preview = useRef<SpeechHandle | null>(null);
  const speechProvider = SPEECH_PROVIDERS.find(
    (provider) => provider.value === voice.speechProvider,
  )!;

  useEffect(() => {
    return () => {
      preview.current?.stop();
    };
  }, []);

  const onPreview = () => {
    if (previewing) {
      preview.current?.stop();
      return;
    }
    setPreviewing(true);
    setSpeechError(null);
    void speak("Merhaba Boss, bu bir ses denemesidir.", voice.speechProvider)
      .then((handle) => {
        preview.current = handle;
        return handle.done;
      })
      .catch((reason: unknown) => {
        setSpeechError(
          reason instanceof Error ? reason.message : String(reason),
        );
      })
      .finally(() => {
        preview.current = null;
        setPreviewing(false);
      });
  };

  const refresh = useCallback(() => {
    void voiceStatus(voice.locale).then(setStatus);
  }, [voice.locale]);

  useEffect(() => {
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refresh]);

  const supported = status?.supported ?? false;
  const blocked =
    status != null && voiceAccessLabel(status, voice.engine) === "Blocked";
  const unasked =
    status != null &&
    voiceAccessLabel(status, voice.engine) === "Not asked yet";

  const onAllow = () => {
    void requestVoiceAccess(voice.engine, voice.locale).then(setStatus);
  };

  const onSaveKey = async (next: string) => {
    setKeyBusy(true);
    setKeyError(null);
    try {
      await saveTranscriptionKey(next);
      setKey("");
      refresh();
    } catch (reason) {
      setKeyError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setKeyBusy(false);
    }
  };

  const commitEndpoint = () => {
    const next = endpoint.trim();
    if (next && next !== voice.cloudEndpoint)
      saveVoiceSettings({ cloudEndpoint: next });
    else setEndpoint(voice.cloudEndpoint);
  };

  const commitModel = () => {
    const next = model.trim();
    if (next && next !== voice.cloudModel)
      saveVoiceSettings({ cloudModel: next });
    else setModel(voice.cloudModel);
  };

  const inputClass =
    "min-w-0 flex-1 bg-transparent text-[12px] text-content outline-none placeholder:text-content/35";
  const fieldClass =
    "flex h-7 w-72 max-w-full shrink-0 items-center rounded-md border border-content/10 px-2 focus-within:border-content/20";

  return (
    <>
      <Group
        title="Dictation"
        description={`Speak into the composer instead of typing. Press ${keybindingShortcutLabel("Composer: Dictate", `${MOD}${SHIFT}E`) ?? "the microphone"} to start and again to finish, or Esc to throw it away. The text stays editable before you send.`}
      >
        <Row
          id="voice-dictation"
          label="Dictation"
          description="Show the microphone in session composers."
        >
          <Toggle
            label="Dictation"
            on={voice.dictation}
            onChange={(next) => saveVoiceSettings({ dictation: next })}
          />
        </Row>
        <Row
          id="voice-access"
          label="Microphone access"
          description={
            status == null
              ? "Checking…"
              : !supported
                ? "Voice input is available on macOS for now."
                : "macOS asks once for the microphone. Only System Settings can change the decision afterwards."
          }
        >
          {status != null && supported ? (
            <>
              <span className="text-[12px] text-content/45">
                {voiceAccessLabel(status, voice.engine)}
              </span>
              {unasked ? (
                <SecondaryButton onClick={onAllow}>Allow</SecondaryButton>
              ) : null}
              {blocked ? (
                <SecondaryButton
                  onClick={() =>
                    openVoicePrivacySettings(
                      status.microphone === "denied" ? "microphone" : "speech",
                    )
                  }
                >
                  Open System Settings
                </SecondaryButton>
              ) : null}
            </>
          ) : null}
        </Row>
      </Group>

      <Group
        title="Voice mode"
        description={`Talk with the agent hands-free. Press ${keybindingShortcutLabel("Composer: Voice Mode", `${MOD}${SHIFT}L`) ?? "the wave button"} in a composer: it listens, sends when you pause, reads the reply aloud, then listens again. Esc or typing interrupts a reply, and typing pauses listening until you send.`}
      >
        <Row
          id="voice-mode-pause"
          label="Pause before sending"
          description="How long you stay quiet before what you said is sent. Longer leaves room to think mid-sentence."
        >
          <Segmented
            label="Pause before sending"
            value={String(voice.conversationPauseMs)}
            options={CONVERSATION_PAUSES.map((ms) => ({
              value: String(ms),
              label: `${ms / 1000} s`,
            }))}
            onChange={(next) =>
              saveVoiceSettings({ conversationPauseMs: Number(next) })
            }
          />
        </Row>
        <Row
          id="voice-mode-read-replies"
          label="Read replies aloud"
          description="Read replies with the selected speech model. Code blocks and links are skipped, and long replies stop early."
        >
          <Toggle
            label="Read replies aloud"
            on={voice.readReplies}
            onChange={(next) => saveVoiceSettings({ readReplies: next })}
          />
        </Row>
        <Row
          id="voice-mode-speech-summary"
          label="Read a short summary"
          description="Read a short summary instead of the whole reply: what was done, its effect, and any question for you. Uses Gemini when a Live voice key is set, otherwise the reply's opening and closing lines."
        >
          <Toggle
            label="Read a short summary"
            on={voice.speechSummary}
            onChange={(next) => saveVoiceSettings({ speechSummary: next })}
          />
        </Row>
        <Row
          id="voice-mode-voice"
          label="Speech model"
          description={`Text is sent over HTTPS to ${speechProvider.host}.`}
        >
          <Select
            label="Speech model"
            value={voice.speechProvider}
            options={SPEECH_PROVIDERS}
            onChange={(next) => {
              preview.current?.stop();
              setSpeechError(null);
              saveVoiceSettings({ speechProvider: next as SpeechProvider });
            }}
          />
          <SecondaryButton onClick={onPreview}>
            {previewing ? "Stop" : "Preview"}
          </SecondaryButton>
          {speechError ? (
            <span role="alert" className="text-xs text-red-500">
              {speechError}
            </span>
          ) : null}
        </Row>
        {voice.speechProvider === "zonos" ? (
          <ZonosVoiceSettings fieldClass={fieldClass} inputClass={inputClass} />
        ) : null}
      </Group>

      <LiveVoiceGroup fieldClass={fieldClass} inputClass={inputClass} />

      <Group
        title="Transcription"
        description="Qwen3-ASR transcribes your microphone live on Rem. Audio is sent over HTTPS to qasr.turel.se."
      >
        <Row
          id="voice-engine"
          label="Transcription engine"
          description={
            voice.engine === "qwen"
              ? "Qwen3-ASR-1.7B on Rem. Live Turkish transcription, no API key required."
              : "Any OpenAI-compatible transcription endpoint, such as OpenAI, Groq, or a local whisper.cpp server. Audio leaves this Mac unless the endpoint is local."
          }
        >
          <Segmented
            label="Transcription engine"
            value={voice.engine}
            options={[
              { value: "qwen", label: "Qwen3-ASR" },
              { value: "cloud", label: "Service" },
            ]}
            onChange={(next) => saveVoiceSettings({ engine: next })}
          />
        </Row>
        <Row
          id="voice-language"
          label="Language"
          description={
            voice.engine === "qwen"
              ? "Qwen detects the language automatically, including Turkish."
              : "The language hint sent to your transcription service."
          }
        >
          <Select
            label="Language"
            value={voice.locale}
            options={VOICE_LANGUAGES}
            onChange={(next) => saveVoiceSettings({ locale: next })}
          />
        </Row>
      </Group>

      <Group
        id="voice-service"
        title="Transcription service"
        description="Used when the engine is Service. Any OpenAI-compatible /v1/audio/transcriptions URL works. Plain http is only allowed for this machine, such as whisper.cpp's whisper-server on 127.0.0.1."
      >
        <Row label="Endpoint">
          <label className={fieldClass}>
            <input
              value={endpoint}
              onChange={(event) => setEndpoint(event.target.value)}
              onBlur={commitEndpoint}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
              }}
              placeholder={DEFAULT_CLOUD_ENDPOINT}
              aria-label="Transcription endpoint"
              autoComplete="off"
              spellCheck={false}
              className={inputClass}
            />
          </label>
        </Row>
        <Row label="Model" description="Sent as the model field.">
          <label className={`${fieldClass} w-52`}>
            <input
              value={model}
              onChange={(event) => setModel(event.target.value)}
              onBlur={commitModel}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
              }}
              placeholder={DEFAULT_CLOUD_MODEL}
              aria-label="Transcription model"
              autoComplete="off"
              spellCheck={false}
              className={inputClass}
            />
          </label>
        </Row>
        <Row
          label="API key"
          description="Stored in Irgatos's app data, readable only by you. A local server usually needs none."
        >
          {status?.cloudKey ? (
            <>
              <span className="text-[12px] text-content/45">Saved</span>
              <SecondaryButton
                onClick={() => void onSaveKey("")}
                disabled={keyBusy}
              >
                Remove
              </SecondaryButton>
            </>
          ) : (
            <div className="flex max-w-full flex-wrap items-center gap-2">
              <label className={`${fieldClass} w-52`}>
                <input
                  type="password"
                  value={key}
                  onChange={(event) => setKey(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && key.trim())
                      void onSaveKey(key.trim());
                  }}
                  placeholder="sk-…"
                  aria-label="Transcription API key"
                  autoComplete="off"
                  spellCheck={false}
                  className={inputClass}
                />
              </label>
              <SecondaryButton
                onClick={() => void onSaveKey(key.trim())}
                disabled={keyBusy || !key.trim()}
              >
                {keyBusy ? "Saving" : "Save"}
              </SecondaryButton>
            </div>
          )}
        </Row>
        {keyError ? (
          <p className="border-b border-content/5 px-4 pb-3 text-[12px] text-red-400/90 last:border-b-0">
            {keyError}
          </p>
        ) : null}
      </Group>
    </>
  );
}
