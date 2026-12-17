import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import {
  clearZonosVoice,
  importZonosVoice,
  saveZonosVoice,
  speak,
  zonosVoice,
  type SpeechHandle,
  type ZonosVoice,
} from "../../../platform/tauri/voice";
import { Row, Select } from "../../settings/ui/sections/primitives";

export const ZONOS_LANGUAGES = [
  { value: "tr", label: "Türkçe", sample: "Merhaba, bu benim klonlanmış sesimin denemesidir." },
  { value: "en_us", label: "English (US)", sample: "Hello, this is a test of my cloned voice." },
  { value: "en_gb", label: "English (UK)", sample: "Hello, this is a test of my cloned voice." },
  { value: "de", label: "Deutsch", sample: "Hallo, das ist ein Test meiner geklonten Stimme." },
  { value: "fr_fr", label: "Français", sample: "Bonjour, ceci est un test de ma voix clonée." },
  { value: "es", label: "Español", sample: "Hola, esta es una prueba de mi voz clonada." },
  { value: "it", label: "Italiano", sample: "Ciao, questa è una prova della mia voce clonata." },
  { value: "ar", label: "العربية", sample: "مرحبا، هذا اختبار لصوتي المستنسخ." },
  { value: "ru", label: "Русский", sample: "Привет, это проверка моего клонированного голоса." },
  { value: "ja", label: "日本語", sample: "こんにちは、これは私のクローン音声のテストです。" },
  { value: "ko", label: "한국어", sample: "안녕하세요, 제 복제된 목소리 테스트입니다." },
  { value: "cmn", label: "中文（普通话）", sample: "你好，这是我克隆声音的测试。" },
];

/** A seed field's text as a seed: blank is random, anything else must be a whole number. */
export function parseSeed(text: string): number | null | undefined {
  const trimmed = text.trim();
  if (!trimmed) return null;
  return /^\d{1,15}$/.test(trimmed) ? Number(trimmed) : undefined;
}

const message = (reason: unknown) =>
  reason instanceof Error ? reason.message : String(reason);

/** Zonos3-Mini rows for Settings → Voice: cloned voice file, seed, language, test. */
export function ZonosVoiceSettings({
  fieldClass,
  inputClass,
}: {
  fieldClass: string;
  inputClass: string;
}) {
  const [voice, setVoice] = useState<ZonosVoice | null>(null);
  const [seed, setSeed] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const test = useRef<SpeechHandle | null>(null);

  useEffect(() => {
    void zonosVoice()
      .then((loaded) => {
        setVoice(loaded);
        setSeed(loaded.seed?.toString() ?? "");
      })
      .catch((reason: unknown) => setError(message(reason)));
    return () => test.current?.stop();
  }, []);

  const run = async (work: () => Promise<ZonosVoice | null>) => {
    setBusy(true);
    setError(null);
    try {
      const next = await work();
      if (next) {
        setVoice(next);
        setSeed(next.seed?.toString() ?? "");
      }
    } catch (reason) {
      setError(message(reason));
    } finally {
      setBusy(false);
    }
  };

  const language = voice?.language ?? "tr";

  const onChoose = () =>
    run(async () => {
      const path = await open({
        multiple: false,
        directory: false,
        filters: [{ name: "Voice embedding", extensions: ["npy", "npz"] }],
      });
      return typeof path === "string" ? importZonosVoice(path) : null;
    });

  const commitSeed = () => {
    const next = parseSeed(seed);
    if (next === undefined) {
      setError("Seed must be a whole number, or blank for random.");
      return;
    }
    if (next !== (voice?.seed ?? null))
      void run(() => saveZonosVoice(next, language));
  };

  const onTest = () => {
    if (testing) {
      test.current?.stop();
      return;
    }
    const sample =
      ZONOS_LANGUAGES.find((option) => option.value === language)?.sample ??
      ZONOS_LANGUAGES[0].sample;
    setTesting(true);
    setError(null);
    void speak(sample, "zonos")
      .then((handle) => {
        test.current = handle;
        return handle.done;
      })
      .catch((reason: unknown) => setError(message(reason)))
      .finally(() => {
        test.current = null;
        setTesting(false);
      });
  };

  return (
    <>
      <Row
        label="Zonos voice file"
        description="A cloned speaker embedding (.npy or .npz, up to 2 MB). Irgatos keeps its own copy, so the original can be deleted."
      >
        <span className="max-w-48 truncate text-[12px] text-content/60">
          {voice?.voiceFileName ?? "Default voice"}
        </span>
        <SecondaryButton onClick={() => void onChoose()} disabled={busy}>
          Choose voice file…
        </SecondaryButton>
        {voice?.voiceFileName ? (
          <SecondaryButton
            onClick={() => void run(clearZonosVoice)}
            disabled={busy}
          >
            Clear
          </SecondaryButton>
        ) : null}
      </Row>
      <Row
        label="Zonos seed"
        description="The same seed gives the same delivery each time. Leave blank for random."
      >
        <label className={`${fieldClass} w-36`}>
          <input
            inputMode="numeric"
            value={seed}
            onChange={(event) => setSeed(event.target.value)}
            onBlur={commitSeed}
            onKeyDown={(event) => {
              if (event.key === "Enter") commitSeed();
            }}
            placeholder="Random"
            aria-label="Zonos seed"
            className={inputClass}
          />
        </label>
      </Row>
      <Row label="Zonos language">
        <Select
          label="Zonos language"
          value={language}
          options={ZONOS_LANGUAGES}
          onChange={(next) =>
            void run(() => saveZonosVoice(voice?.seed ?? null, next))
          }
        />
        <SecondaryButton onClick={onTest}>
          {testing ? "Stop" : "Test voice"}
        </SecondaryButton>
        {error ? (
          <span role="alert" className="text-xs text-red-500">
            {error}
          </span>
        ) : null}
      </Row>
    </>
  );
}
