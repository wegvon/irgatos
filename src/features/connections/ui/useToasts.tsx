import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { LAYER } from "../../../shared/lib/layers";
import { X } from "../../../shared/ui/icons";

export type ToastState = "running" | "done" | "warn" | "error";
type Toast = { id: number; text: string; state: ToastState };

/** Bottom-right status toasts: finished ones fade, problems stay until dismissed. */
export function useToasts() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const sequence = useRef(0);

  const push = (text: string, state: ToastState = "running") => {
    const id = ++sequence.current;
    setToasts((current) => [...current, { id, text, state }]);
    return id;
  };
  const update = (id: number, text: string, state: ToastState) =>
    setToasts((current) => current.map((entry) => (entry.id === id ? { id, text, state } : entry)));

  useEffect(() => {
    if (!toasts.some((toast) => toast.state === "done")) return;
    const timer = setTimeout(
      () => setToasts((current) => current.filter((toast) => toast.state !== "done")),
      6000,
    );
    return () => clearTimeout(timer);
  }, [toasts]);

  const element: ReactNode = toasts.length
    ? createPortal(
        <div
          className="pointer-events-none fixed bottom-4 right-4 flex w-[min(360px,calc(100vw-32px))] flex-col gap-2"
          style={{ zIndex: LAYER.toast }}
        >
          {toasts.map((toast) => (
            <div
              key={toast.id}
              role={toast.state === "error" ? "alert" : "status"}
              className={`pointer-events-auto flex items-start gap-2 rounded-xl border bg-background-base px-3 py-2 text-[12px] shadow-xl shadow-black/30 ${
                toast.state === "error"
                  ? "border-red-400/30 text-red-300"
                  : toast.state === "warn"
                    ? "border-amber-400/30 text-amber-200"
                    : "border-content/12 text-content/85"
              }`}
            >
              <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{toast.text}</span>
              {toast.state !== "running" ? (
                <button
                  type="button"
                  aria-label="Dismiss"
                  onClick={() => setToasts((current) => current.filter((entry) => entry.id !== toast.id))}
                  className="shrink-0 rounded p-0.5 text-content/50 hover:bg-content/8 hover:text-content"
                >
                  <X className="size-3" />
                </button>
              ) : null}
            </div>
          ))}
        </div>,
        document.body,
      )
    : null;

  return { push, update, element };
}
