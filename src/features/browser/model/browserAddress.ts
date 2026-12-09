const SEARCH_URL = "https://www.google.com/search?q=";

const LOOPBACK =
  /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])(:\d{1,5})?([/?#].*)?$/i;
const IPV4 = /^(\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?([/?#].*)?$/;
const HOST_PORT = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?):\d{1,5}(?:[/?#].*)?$/i;
const HOST_LIKE =
  /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(:\d{1,5})?([/?#].*)?$/i;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const NON_HTTP_SCHEMES = new Set([
  "about",
  "blob",
  "data",
  "file",
  "javascript",
  "mailto",
  "tauri",
  "tel",
  "vbscript",
]);

export type AddressResult = { url: string } | { error: string };

/** Octets a browser will open: four dotted decimal parts, each 0-255. */
function isIpv4(address: string): boolean {
  const octets = address.split(".");
  return octets.length === 4 && octets.every((octet) => Number(octet) <= 255);
}

function tryUrl(raw: string): AddressResult | null {
  try {
    return { url: new URL(raw).href };
  } catch {
    return null;
  }
}

/**
 * What the address bar opens for typed text: a full web address, a bare host
 * (`example.com`, `localhost:3000`, `100.64.237.24:8088`), or otherwise a web
 * search.
 */
export function resolveAddress(input: string): AddressResult | null {
  const text = input.trim();
  if (!text) return null;
  if (/^https?:\/\//i.test(text)) {
    return tryUrl(text) ?? { error: "That address isn't valid" };
  }
  if (LOOPBACK.test(text)) {
    const resolved = tryUrl(`http://${text}`);
    if (resolved) return resolved;
  }
  const ipv4 = IPV4.exec(text);
  if (!/\s/.test(text) && ipv4 && isIpv4(ipv4[1])) {
    const resolved = tryUrl(`http://${text}`);
    if (resolved) return resolved;
  }
  if (!/\s/.test(text) && HOST_LIKE.test(text)) {
    const resolved = tryUrl(`https://${text}`);
    if (resolved) return resolved;
  }
  const hostPort = HOST_PORT.exec(text);
  if (
    !/\s/.test(text) &&
    hostPort &&
    !NON_HTTP_SCHEMES.has(hostPort[1].toLowerCase())
  ) {
    const resolved = tryUrl(`http://${text}`);
    if (resolved) return resolved;
  }
  if (SCHEME.test(text) && !/\s/.test(text)) {
    return { error: "Only web addresses (http or https) can be opened" };
  }
  return { url: SEARCH_URL + encodeURIComponent(text) };
}

/** The address bar shows pages without a trailing slash on the bare origin. */
export function displayAddress(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.pathname === "/" && !parsed.search && !parsed.hash) {
      return `${parsed.protocol}//${parsed.host}`;
    }
  } catch {
    // Pages report whatever the engine loaded; show it unchanged.
  }
  return url;
}
