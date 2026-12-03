import { useEffect, useState } from "react";
import {
  phoneLinkPairing,
  phoneLinkStatus,
  removePhone,
  setPhoneLinkEnabled,
  setPhoneRelay,
  type PairingOffer,
  type PhoneLinkStatus,
} from "../model/phoneLink";

const button =
  "rounded-lg bg-selection px-3 py-2 text-[13px] font-medium hover:bg-selection-hover disabled:opacity-40";

/** The QR's SVG as an image source: it is drawn by this app, never by a page. */
function svgSource(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function lastSeen(at: number | null): string {
  if (!at) return "Never connected";
  return `Last connected ${new Date(at).toLocaleString()}`;
}

/** Settings → Connections: pair the Irgatos iPhone app with this Mac. */
export function PhoneLinkSettings() {
  const [status, setStatus] = useState<PhoneLinkStatus | null>(null);
  const [offer, setOffer] = useState<PairingOffer | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [relayUrl, setRelayUrl] = useState("");
  const [relayToken, setRelayToken] = useState("");

  useEffect(() => {
    phoneLinkStatus()
      .then((next) => {
        setStatus(next);
        setRelayUrl(next.relay?.url ?? "");
      })
      .catch((e) => setError(String(e)));
  }, []);

  // While a relay connects, look again now and then.
  const relayPending = !!status?.enabled && !!status.relay && !status.relay.connected;
  useEffect(() => {
    if (!relayPending) return;
    const timer = setInterval(() => {
      phoneLinkStatus().then(setStatus).catch(() => {});
    }, 3000);
    return () => clearInterval(timer);
  }, [relayPending]);

  // A code lasts ten minutes; its QR goes away with it.
  useEffect(() => {
    if (!offer) return;
    const left = offer.expiresAt - Date.now();
    const timer = setTimeout(() => setOffer(null), Math.max(0, left));
    return () => clearTimeout(timer);
  }, [offer]);

  const run = async (action: () => Promise<PhoneLinkStatus>) => {
    setBusy(true);
    setError("");
    try {
      setStatus(await action());
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const pair = async () => {
    setError("");
    try {
      setOffer(await phoneLinkPairing());
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    <div
      data-setting-id="phone-link"
      className="mt-8 flex flex-col gap-3 border-t border-stroke pt-6"
    >
      <div className="flex items-end justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-[13px] font-semibold text-content">
            iPhone app
          </h2>
          <p className="mt-1 text-[12px] leading-relaxed text-content/45">
            Talk to your Irgats and chats from the Irgatos iPhone app. The phone
            connects to this Mac over Wi-Fi or Tailscale, end to end encrypted,
            and only after you allow it here.
          </p>
        </div>
        <button
          className={`${button} shrink-0`}
          disabled={busy || !status}
          onClick={() => {
            setOffer(null);
            void run(() => setPhoneLinkEnabled(!status?.enabled));
          }}
        >
          {status?.enabled ? "Turn off" : "Turn on"}
        </button>
      </div>
      {status?.enabled ? (
        <div className="flex flex-col gap-3 rounded-xl border border-stroke px-4 py-4 text-[12px]">
          <div className="flex items-center justify-between gap-3">
            <span className="text-content/60">
              {!status.running
                ? "Not running."
                : status.urls.length
                  ? `Phones reach this Mac at ${status.urls.join(", ")}.`
                  : "Running, but this Mac has no Wi-Fi or Tailscale address a phone could reach."}
            </span>
            <button
              className={`${button} shrink-0`}
              disabled={!status.running || !status.urls.length}
              onClick={() => void pair()}
            >
              Pair iPhone
            </button>
          </div>
          {offer ? (
            <div className="flex items-center gap-4">
              <img
                src={svgSource(offer.qr)}
                alt="Pairing QR code"
                className="h-48 w-48 shrink-0 rounded-lg bg-white p-2"
              />
              <span className="text-content/60">
                Scan this with the Irgatos app within ten minutes. This Mac then
                asks whether to let the phone in: allow it only if both screens
                show the same six digits.
              </span>
            </div>
          ) : null}
          <div className="flex flex-col gap-2 border-t border-stroke pt-3">
            <span className="text-content/60">
              Away from home, phones go through your own Cloudflare relay
              (vendor/codync/relay-worker). It only passes encrypted messages
              along.
            </span>
            <div className="flex items-center gap-2">
              <input
                className="min-w-0 flex-1 rounded-md bg-content/5 px-2 py-1.5 text-[12px]"
                placeholder="https://irgatos-relay.example.workers.dev"
                value={relayUrl}
                onChange={(e) => setRelayUrl(e.target.value)}
              />
              <input
                className="w-44 rounded-md bg-content/5 px-2 py-1.5 text-[12px]"
                type="password"
                placeholder={status.relay ? "Token (saved)" : "Relay token"}
                value={relayToken}
                onChange={(e) => setRelayToken(e.target.value)}
              />
              <button
                className={button}
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const next = await setPhoneRelay(relayUrl, relayToken);
                    setRelayToken("");
                    return next;
                  })
                }
              >
                {relayUrl.trim() ? "Save" : "Turn off"}
              </button>
            </div>
            {status.relay ? (
              <span className={status.relay.connected ? "text-content/60" : "text-content/45"}>
                {status.relay.connected
                  ? "Connected to the relay. New pairing codes include it."
                  : status.relay.lastError
                    ? `Not connected: ${status.relay.lastError}`
                    : "Connecting to the relay…"}
              </span>
            ) : null}
          </div>
          {status.devices.length ? (
            <div className="flex flex-col gap-2">
              {status.devices.map((device) => (
                <div key={device.key} className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate">
                    <span className="text-content">{device.name}</span>
                    <span className="text-content/45">
                      {" · "}
                      {lastSeen(device.lastSeenAt)}
                    </span>
                  </span>
                  <button
                    className={button}
                    disabled={busy}
                    onClick={() => void run(() => removePhone(device.key))}
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <span className="text-content/45">No phone is paired yet.</span>
          )}
        </div>
      ) : null}
      {status?.error || error ? (
        <div className="text-[12px] text-red-400">{status?.error || error}</div>
      ) : null}
    </div>
  );
}
