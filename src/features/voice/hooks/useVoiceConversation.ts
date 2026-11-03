import { useCallback, useEffect, useRef, useState } from "react";
import { speak, summarizeReply } from "../../../platform/tauri/voice";
import { createEndpointer, type Endpointer } from "../model/endpointing";
import { replySummary, spokenReply, type Reply } from "../model/spokenReply";
import { loadVoiceSettings } from "../model/voiceSettings";
import type { VoiceAsk } from "../model/voiceAsk";
import type { Dictation } from "./useDictation";

export type ConversationPhase =
  | "off"
  /** Between turns, about to open the microphone. */
  | "ready"
  | "listening"
  /** The pause was long enough; the transcript is settling, then it sends. */
  | "sending"
  | "waiting"
  | "speaking"
  /** The draft has typed text, or a key was just pressed. */
  | "paused";

type Options = {
  dictation: Dictation;
  /** The composer can take voice right now: visible, enabled, supported. */
  available: boolean;
  busy: boolean;
  draftEmpty: boolean;
  /** The agent's last finished reply in this session. */
  reply: Reply | null;
  /**
   * What the agent waits on the user for (a question, an approval). Voice
   * mode asks it and listens even though the agent counts as busy.
   */
  ask?: VoiceAsk | null;
  /** Finish the capture and send what was heard. */
  send: () => void;
};

/** Typing, then a pause this long, before the microphone opens again. */
export const TYPING_GRACE_MS = 1500;
/** A capture that ends this quickly with nothing heard waits before retrying. */
const RETRY_MS = 1500;
/** A quiet capture restarts before the recognizer's own one-minute limit. */
const IDLE_RESTART_MS = 50_000;
const TICK_MS = 100;
const SENT_HOLD_MS = 1500;

export function useVoiceConversation({
  dictation,
  available,
  busy,
  draftEmpty,
  reply,
  ask = null,
  send,
}: Options) {
  const [on, setOn] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [heard, setHeard] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const speakingRef = useRef(false);
  /** The utterance playing, or the summary it is still waiting for. */
  const speechRef = useRef<{ stop: () => void } | null>(null);
  const spokenRef = useRef<string | null>(null);
  const ownsCaptureRef = useRef(false);
  const endpointerRef = useRef<Endpointer | null>(null);
  const captureStartedRef = useRef(0);
  const holdUntilRef = useRef(0);
  const holdReasonRef = useRef<"typing" | "retry" | "sent">("retry");
  const sendRef = useRef(send);
  sendRef.current = send;
  const replyRef = useRef(reply);
  replyRef.current = reply;
  const askRef = useRef(ask);
  askRef.current = ask;
  /** The ask last read out, so it is read once and then listened for. */
  const askedRef = useRef<string | null>(null);

  const stopSpeaking = useCallback(() => {
    speechRef.current?.stop();
  }, []);

  const hold = useCallback(
    (until: number, reason: "typing" | "retry" | "sent") => {
      if (until > holdUntilRef.current) {
        holdUntilRef.current = until;
        holdReasonRef.current = reason;
      }
      setTick((value) => value + 1);
    },
    [],
  );

  /**
   * Reads `fallback`, or with `reply`, Gemini's summary of it when there is
   * one. Stopping while the summary is on its way skips the reading.
   */
  const startSpeaking = useCallback((fallback: string, reply?: string) => {
    const settings = loadVoiceSettings();
    // A failure on an earlier reply is not news once the next one starts.
    setError(null);
    speakingRef.current = true;
    setSpeaking(true);
    let stopped = false;
    const finish = () => {
      speechRef.current = null;
      speakingRef.current = false;
      setSpeaking(false);
    };
    speechRef.current = {
      stop: () => {
        stopped = true;
        finish();
      },
    };
    void (
      reply ? summarizeReply(reply, settings.locale) : Promise.resolve(null)
    )
      .then((summary) => {
        if (stopped || !speakingRef.current) return;
        speechRef.current = null;
        return speak(summary ?? fallback, settings.speechProvider).then(
          (handle) => {
            speechRef.current = handle;
            if (!speakingRef.current) handle.stop();
            return handle.done;
          },
        );
      })
      .catch((reason: unknown) => {
        setError(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => {
        if (!stopped) finish();
      });
  }, []);

  const { phase: capturePhase, error: captureError } = dictation;
  const { start: startCapture, detach: detachCapture } = dictation;

  const turnOff = useCallback(() => {
    setOn(false);
    setHeard(false);
    setError(null);
    speakingRef.current = false;
    speechRef.current?.stop();
    if (ownsCaptureRef.current) detachCapture();
    ownsCaptureRef.current = false;
  }, [detachCapture]);

  const turnOn = useCallback(() => {
    setError(null);
    spokenRef.current = replyRef.current?.id ?? null;
    askedRef.current = null;
    holdUntilRef.current = 0;
    setOn(true);
  }, []);

  const toggle = useCallback(() => {
    if (on) turnOff();
    else turnOn();
  }, [on, turnOff, turnOn]);

  useEffect(() => {
    if (on && !available) turnOff();
  }, [available, on, turnOff]);

  // A refused permission or a broken microphone would fail every retry.
  useEffect(() => {
    if (on && captureError) turnOff();
  }, [captureError, on, turnOff]);

  useEffect(() => {
    if (capturePhase !== "idle") return;
    if (ownsCaptureRef.current) {
      ownsCaptureRef.current = false;
      setHeard(false);
      if (
        !endpointerRef.current?.heard() &&
        Date.now() - captureStartedRef.current < RETRY_MS
      )
        hold(Date.now() + RETRY_MS, "retry");
    }
  }, [capturePhase, hold]);

  // Decides what happens next between turns: read the new reply, or listen.
  useEffect(() => {
    if (!on || !available || speakingRef.current) return;
    const asking = askRef.current;
    if (busy && !asking) return;
    if (asking && asking.id !== askedRef.current) {
      if (capturePhase !== "idle") return;
      askedRef.current = asking.id;
      startSpeaking(asking.text);
      return;
    }
    const latest = asking ? null : replyRef.current;
    if (latest && latest.id !== spokenRef.current) {
      spokenRef.current = latest.id;
      const { readReplies, speechSummary } = loadVoiceSettings();
      const text = speechSummary
        ? replySummary(latest.text)
        : spokenReply(latest.text);
      if (text && readReplies && capturePhase === "idle") {
        startSpeaking(text, speechSummary ? latest.text : undefined);
        return;
      }
    }
    if (capturePhase !== "idle" || captureError || !draftEmpty) return;
    const wait = holdUntilRef.current - Date.now();
    if (wait > 0) {
      const timer = window.setTimeout(
        () => setTick((value) => value + 1),
        wait,
      );
      return () => window.clearTimeout(timer);
    }
    ownsCaptureRef.current = true;
    endpointerRef.current = createEndpointer({
      pauseMs: loadVoiceSettings().conversationPauseMs,
    });
    captureStartedRef.current = Date.now();
    void startCapture();
  }, [
    available,
    busy,
    captureError,
    capturePhase,
    draftEmpty,
    on,
    reply?.id,
    ask?.id,
    speaking,
    startCapture,
    startSpeaking,
    tick,
  ]);

  // Watches a voice-mode capture for the pause that ends the turn.
  const { levels, cancel: cancelCapture } = dictation;
  useEffect(() => {
    if (!on || capturePhase !== "listening" || !ownsCaptureRef.current) return;
    const endpointer = endpointerRef.current;
    if (!endpointer) return;
    const unsubscribe = levels.subscribe(() =>
      endpointer.level(levels.get(), Date.now()),
    );
    const timer = window.setInterval(() => {
      const now = Date.now();
      setHeard(endpointer.heard());
      if (endpointer.ended(now)) {
        window.clearInterval(timer);
        // The send is async; the agent may not report busy right away.
        hold(now + SENT_HOLD_MS, "sent");
        sendRef.current();
      } else if (
        !endpointer.heard() &&
        now - captureStartedRef.current > IDLE_RESTART_MS
      ) {
        window.clearInterval(timer);
        cancelCapture();
      }
    }, TICK_MS);
    return () => {
      unsubscribe();
      window.clearInterval(timer);
    };
  }, [cancelCapture, capturePhase, hold, levels, on]);

  useEffect(() => {
    if (busy && holdReasonRef.current === "sent") holdUntilRef.current = 0;
  }, [busy]);

  // A turn started some other way; nothing said yet is not worth keeping open.
  useEffect(() => {
    if (
      !on ||
      !busy ||
      askRef.current ||
      capturePhase === "idle" ||
      !ownsCaptureRef.current
    )
      return;
    if (!endpointerRef.current?.heard()) cancelCapture();
  }, [busy, cancelCapture, capturePhase, on]);

  useEffect(
    () => () => {
      speakingRef.current = false;
      speechRef.current?.stop();
    },
    [],
  );

  /** The recognizer produced new words in a voice-mode capture. */
  const noteWords = useCallback(() => {
    if (ownsCaptureRef.current) endpointerRef.current?.words(Date.now());
  }, []);

  /** A key went down in the composer: reading stops and listening waits. */
  const noteTyping = useCallback(() => {
    if (!on) return;
    stopSpeaking();
    hold(Date.now() + TYPING_GRACE_MS, "typing");
  }, [hold, on, stopSpeaking]);

  const phase: ConversationPhase = !on
    ? "off"
    : speaking
      ? "speaking"
      : capturePhase === "finishing"
        ? "sending"
        : capturePhase !== "idle"
          ? "listening"
          : busy && !ask
            ? "waiting"
            : !draftEmpty ||
                (holdReasonRef.current === "typing" &&
                  holdUntilRef.current > Date.now())
              ? "paused"
              : "ready";

  return {
    on,
    phase,
    /** Speech was heard in this capture, so a pause will send it. */
    heard,
    error,
    clearError: useCallback(() => setError(null), []),
    toggle,
    turnOff,
    stopSpeaking,
    noteWords,
    noteTyping,
    /** Says a line (asking again, say), then listens as usual. */
    say: useCallback(
      (text: string) => {
        if (on) startSpeaking(text);
      },
      [on, startSpeaking],
    ),
  };
}

export type VoiceConversation = ReturnType<typeof useVoiceConversation>;
