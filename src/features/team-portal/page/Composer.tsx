import {
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import {
  chatErrorText,
  MAX_FILE_BYTES,
  MAX_FILES,
  uploadFile,
  type TeamUpload,
} from "./client";

interface Pending {
  key: number;
  name: string;
  upload?: TeamUpload;
}

/**
 * Message box with file attach, drag-and-drop and pasted images. Files
 * upload as soon as they are added; `onSend` gets their upload ids and
 * resolves true once the message is accepted.
 */
export function Composer({
  disabledReason,
  placeholder = "Mesajınızı yazın…",
  onSend,
}: {
  disabledReason?: string;
  placeholder?: string;
  onSend: (text: string, files: TeamUpload[]) => Promise<boolean>;
}) {
  const [text, setText] = useState("");
  const [files, setShownFiles] = useState<Pending[]>([]);
  // Mirrors `files` synchronously, so two adds in one tick share the 10-file cap.
  const current = useRef<Pending[]>([]);
  const setFiles = (next: (all: Pending[]) => Pending[]) => {
    current.current = next(current.current);
    setShownFiles(current.current);
  };
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [dragging, setDragging] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const nextKey = useRef(0);

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [text]);

  const disabled = !!disabledReason;
  const uploading = files.some((f) => !f.upload);
  const canSend = !disabled && !sending && !uploading && !!text.trim();

  const add = (list: Iterable<File>) => {
    if (disabled) return;
    const incoming = [...list];
    const room = MAX_FILES - current.current.length;
    if (incoming.length > room) setError(`En fazla ${MAX_FILES} dosya ekleyebilirsiniz.`);
    else setError("");
    for (const file of incoming.slice(0, Math.max(0, room))) {
      if (file.size > MAX_FILE_BYTES) {
        setError(`"${file.name}" 10 MB sınırını aşıyor.`);
        continue;
      }
      const key = nextKey.current++;
      setFiles((all) => [...all, { key, name: file.name || "görsel" }]);
      uploadFile(file).then(
        (upload) =>
          setFiles((all) => all.map((f) => (f.key === key ? { ...f, upload } : f))),
        (failure) => {
          setFiles((all) => all.filter((f) => f.key !== key));
          setError(chatErrorText(failure));
        },
      );
    }
  };

  const send = async () => {
    if (!canSend) return;
    setSending(true);
    setError("");
    try {
      const sent = await onSend(
        text.trim(),
        files.flatMap((f) => (f.upload ? [f.upload] : [])),
      );
      if (sent) {
        setText("");
        setFiles(() => []);
      }
    } catch (failure) {
      setError(chatErrorText(failure));
    } finally {
      setSending(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  };

  const onPaste = (event: ClipboardEvent) => {
    const pasted = [...event.clipboardData.files];
    if (!pasted.length) return;
    event.preventDefault();
    add(pasted);
  };

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    add(event.dataTransfer.files);
  };

  return (
    <div
      className={`tp-composer${dragging ? " tp-dragging" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        if (!disabled) setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
    >
      {disabledReason && <p className="tp-notice">{disabledReason}</p>}
      {error && (
        <p className="tp-error" role="alert">
          {error}
        </p>
      )}
      {files.length > 0 && (
        <ul className="tp-chips" aria-label="Ekler">
          {files.map((f) => (
            <li key={f.key} className={`tp-chip${f.upload ? "" : " tp-uploading"}`}>
              <span>{f.name}</span>
              <button
                type="button"
                aria-label={`${f.name} kaldır`}
                onClick={() => setFiles((all) => all.filter((x) => x.key !== f.key))}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="tp-composer-row">
        <button
          type="button"
          className="tp-icon-button"
          aria-label="Dosya ekle"
          title="Dosya ekle"
          disabled={disabled || files.length >= MAX_FILES}
          onClick={() => picker.current?.click()}
        >
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <path
              d="M21 11.5l-8.5 8.5a5 5 0 01-7-7L14 4.5a3.3 3.3 0 014.7 4.7L10.2 17.7a1.7 1.7 0 01-2.4-2.4L15.5 7.6"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
            />
          </svg>
        </button>
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files) add(e.target.files);
            e.target.value = "";
          }}
        />
        <textarea
          ref={area}
          rows={1}
          value={text}
          disabled={disabled}
          placeholder={disabled ? "" : placeholder}
          aria-label="Mesaj"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
        />
        <button
          type="button"
          className="tp-button tp-primary tp-send"
          disabled={!canSend}
          onClick={() => void send()}
        >
          {sending ? "Gönderiliyor…" : "Gönder"}
        </button>
      </div>
    </div>
  );
}
