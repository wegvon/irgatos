import { invoke } from "@tauri-apps/api/core";

/**
 * Servers whose self-signed certificate the user chose to trust, kept as
 * `host:port` keys by the native side. Nothing here trusts a server by itself:
 * `trustCert` runs only from the user's "Trust & Continue" click.
 */

/** The same `lowercase_host:port` key the native store uses, or null. */
export function certKey(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || !parsed.hostname) return null;
    return `${parsed.hostname.toLowerCase()}:${parsed.port || "443"}`;
  } catch {
    return null;
  }
}

export function trustCert(originOrUrl: string) {
  return invoke<string>("browser_trust_cert", { originOrUrl });
}

export function untrustCert(originOrUrl: string) {
  return invoke<void>("browser_untrust_cert", { originOrUrl });
}

export function trustedCerts() {
  return invoke<string[]>("browser_trusted_certs");
}

/** The note an agent gets when `browser.open` hits an untrusted certificate. */
export function certErrorNote(host: string) {
  return `The page did not open: ${host} uses a self-signed or unverifiable security certificate that the user has not trusted. Ask the user to click "Trust & Continue" in the Browser panel if they trust this server, then open it again. Do not try to get around the warning.`;
}
