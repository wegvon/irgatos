/**
 * Opens a workspace page from anywhere (the Abotix sidebar, Home's cards, the
 * project rail) without threading another callback through the shell: the
 * page navigation hook listens for this event and opens the page itself.
 */
export type OpenSurfaceTarget = "fleet-home" | "mail" | "notes";

export const OPEN_SURFACE_EVENT = "irgat:open-surface";

/** Fleet's remembered tab; FleetView reads it when it mounts. */
export const FLEET_MODE_KEY = "irgatos.fleet.mode.v1";

/** Tells an open Fleet to switch to its Home tab. */
export const FLEET_HOME_EVENT = "irgat:fleet-home";

export function requestOpenSurface(surface: OpenSurfaceTarget): void {
  window.dispatchEvent(new CustomEvent(OPEN_SURFACE_EVENT, { detail: { surface } }));
}

/** Puts Fleet on Home, whether it is open already or opens next. */
export function showFleetHome(): void {
  try {
    localStorage.setItem(FLEET_MODE_KEY, "home");
  } catch {
    // Not remembered; an open Fleet still switches below.
  }
  window.dispatchEvent(new Event(FLEET_HOME_EVENT));
}

export function subscribeOpenSurface(
  onOpen: (surface: OpenSurfaceTarget) => void,
): () => void {
  const listener = (event: Event) => {
    const surface = (event as CustomEvent<{ surface?: OpenSurfaceTarget }>).detail?.surface;
    if (surface === "fleet-home" || surface === "mail" || surface === "notes") onOpen(surface);
  };
  window.addEventListener(OPEN_SURFACE_EVENT, listener);
  return () => window.removeEventListener(OPEN_SURFACE_EVENT, listener);
}
