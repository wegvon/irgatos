import { memoryDate, memoryExpired, redactSecrets } from "./irgatMemory";

/**
 * Memory every Irgat reads: what the user wants all of them to keep in mind
 * ("herkes hatırlasın"). One list for the whole team, so a rule told once
 * holds everywhere instead of in the one Irgat that heard it. Entries are
 * the same dated bullets as MEMORY.md, each naming the Irgat that saved it.
 */
const KEY = "irgat:team-memory";
const CHANGED = "irgat:team-memory-changed";

/** Only this much of the team memory loads into a turn. */
export const TEAM_MEMORY_MAX_LINES = 60;

export function loadTeamMemory(): string {
  try {
    return localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
}

export function saveTeamMemory(text: string): void {
  try {
    if (text.trim()) localStorage.setItem(KEY, redactSecrets(text));
    else localStorage.removeItem(KEY);
  } catch {
    return;
  }
  try {
    window.dispatchEvent(new Event(CHANGED));
  } catch {
    // No window in tests or workers.
  }
}

export function subscribeTeamMemory(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY) listener();
  };
  window.addEventListener(CHANGED, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGED, listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** A short fingerprint, so a session is handed the team memory once per change. */
export function teamMemoryHash(text = teamMemoryForTurn()): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  return (hash >>> 0).toString(36);
}

/** The live, unexpired entries that load, newest kept when it is too long. */
export function teamMemoryForTurn(text = loadTeamMemory(), date = memoryDate()): string {
  const live = text
    .split("\n")
    .filter((line) => line.trim() && !line.includes("~~") && !memoryExpired(line, date));
  return live.slice(-TEAM_MEMORY_MAX_LINES).join("\n");
}
