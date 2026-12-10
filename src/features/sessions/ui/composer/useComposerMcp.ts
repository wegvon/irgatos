import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { type McpConnection } from "../../../settings/model/mcp";
import {
  getCachedMcpSettings,
  loadMcpSettings,
  subscribeMcpSettings,
  type McpSettingsSnapshot,
} from "../../../settings/model/mcpSettingsCache";
import { resizeComposer } from "../../model/composerResize";
import { getComposerMcpTags, setComposerMcpTags } from "../../model/draftCache";
import {
  newMcpTag,
  taggedMcpServers,
  type McpTag,
} from "../../model/mcpPicker";
import type { HarnessId } from "../../model/session";

/** State and handlers for the composer's `/mcp` server picker and its tags. */
export function useComposerMcp({
  field,
  executionCwd,
  harness,
  sessionId,
  onTagInserted,
}: {
  field: RefObject<HTMLTextAreaElement | null>;
  executionCwd: string;
  harness: HarnessId;
  sessionId?: string;
  /** Runs after a tag is written into the field, with the new text. */
  onTagInserted: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [connections, setConnections] = useState<McpConnection[]>([]);
  const [status, setStatus] = useState<Map<string, string>>(new Map());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<McpTag[]>(() =>
    sessionId ? getComposerMcpTags(sessionId) : [],
  );
  const insertAt = useRef<number | null>(null);

  const openPicker = useCallback(() => {
    setConnections([]);
    setStatus(new Map());
    setError("");
    setLoading(true);
    setOpen(true);
  }, []);

  useEffect(() => {
    if (!open) return;
    const apply = (snapshot: McpSettingsSnapshot) => {
      setConnections(snapshot.servers);
      setStatus(
        new Map(
          snapshot.servers
            .filter((server) => server.provider === "claude")
            .map((server) => [server.name, server.status]),
        ),
      );
      setError(snapshot.error);
      setLoading(false);
    };
    const stop = subscribeMcpSettings(executionCwd, apply);
    const cached = getCachedMcpSettings(executionCwd);
    if (cached) apply(cached);
    void loadMcpSettings(executionCwd, false, {
      claudeHealth: harness === "claude",
    });
    return stop;
  }, [executionCwd, harness, open]);

  useEffect(() => {
    setOpen(false);
  }, [executionCwd, harness, sessionId]);

  useEffect(() => {
    if (sessionId) setComposerMcpTags(sessionId, selected);
  }, [sessionId, selected]);

  const pick = (server: McpConnection) => {
    const el = field.current;
    if (!el) return;
    const previous = selected.find(
      (item) =>
        item.server.provider === server.provider &&
        item.server.name === server.name &&
        item.server.scope === server.scope &&
        item.server.configPath === server.configPath,
    );
    const tag = previous ?? newMcpTag(server, selected);
    if (!previous) setSelected((current) => [...current, tag]);
    if (!previous || !taggedMcpServers(el.value, [tag]).length) {
      const at = Math.min(
        insertAt.current ?? el.selectionStart,
        el.value.length,
      );
      const before = el.value.slice(0, at);
      const after = el.value.slice(at);
      const leading = before && !/\s$/.test(before) ? " " : "";
      const trailing = after && /^\s/.test(after) ? "" : " ";
      const insertion = `${leading}${tag.token}${trailing}`;
      const next = before + insertion + after;
      el.value = next;
      resizeComposer(el);
      el.setSelectionRange(at + insertion.length, at + insertion.length);
      onTagInserted(next);
    }
    insertAt.current = null;
    setOpen(false);
    el.focus();
  };

  const manage = () => {
    insertAt.current = null;
    setOpen(false);
    window.dispatchEvent(new Event("irgat:open-mcp-settings"));
  };

  const dismiss = (reason: "escape" | "outside") => {
    insertAt.current = null;
    setOpen(false);
    if (reason === "escape") field.current?.focus();
  };

  return {
    open,
    setOpen,
    openPicker,
    connections,
    status,
    loading,
    error,
    selected,
    setSelected,
    insertAt,
    pick,
    manage,
    dismiss,
  };
}
