import { useSyncExternalStore } from "react";

/** The page's interface: the original one, or the Vigil design (light only). */
export type Look = "classic" | "vigil";

const KEY = "irgatos.web.look";
const CHANGE = "irgatos:web-look";

export function storedLook(): Look {
  try {
    return localStorage.getItem(KEY) === "vigil" ? "vigil" : "classic";
  } catch {
    return "classic";
  }
}

/** Puts `ui-vigil` on <html>, so Vigil's tokens and look apply page-wide. */
export function applyLook(look: Look = storedLook()) {
  document.documentElement.classList.toggle("ui-vigil", look === "vigil");
}

/** Kept on this device: a phone and an iPad can each pick their own. */
export function setLook(look: Look) {
  try {
    localStorage.setItem(KEY, look);
  } catch {
    // Private browsing: the pick holds until the page reloads.
  }
  applyLook(look);
  window.dispatchEvent(new Event(CHANGE));
}

function subscribe(onChange: () => void) {
  window.addEventListener(CHANGE, onChange);
  return () => window.removeEventListener(CHANGE, onChange);
}

const current = () =>
  document.documentElement.classList.contains("ui-vigil") ? "vigil" : "classic";

export function useLook(): Look {
  return useSyncExternalStore(subscribe, current, () => "classic");
}
