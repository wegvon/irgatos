import { useEffect, useState } from "react";
import type {
  TeamPortalConfig,
  TeamPortalConfigInput,
  TeamPortalStatus,
  TunnelState,
} from "../model/teamPortalApi";

export const button =
  "rounded-lg bg-selection px-3 py-2 text-[13px] font-medium hover:bg-selection-hover disabled:opacity-40";
export const field =
  "min-w-0 flex-1 rounded-md border border-stroke bg-transparent px-2 py-1.5 text-[12px] text-content outline-none focus:border-accent";

const STATE_LABEL: Record<TunnelState, string> = {
  running: "Çalışıyor",
  starting: "Bağlanıyor",
  stopped: "Durduruldu",
  error: "Hata",
};
const STATE_TONE: Record<TunnelState, string> = {
  running: "bg-emerald-500/15 text-emerald-500",
  starting: "bg-amber-500/15 text-amber-500",
  stopped: "bg-content/8 text-content/55",
  error: "bg-red-500/15 text-red-400",
};

type Props = {
  status: TeamPortalStatus;
  config: TeamPortalConfig;
  busy: boolean;
  onToggleTunnel: () => void;
  onSave: (input: TeamPortalConfigInput) => Promise<boolean>;
  onCopy: (label: string, value: string) => void;
  copied: string;
};

/** Boss's permanent Cloudflare Tunnel: status, token, public URL and setup. */
export function TunnelCard({ status, config, busy, onToggleTunnel, onSave, onCopy, copied }: Props) {
  const [publicUrl, setPublicUrl] = useState(config.publicUrl);
  const [token, setToken] = useState("");
  const [replacing, setReplacing] = useState(false);
  useEffect(() => setPublicUrl(config.publicUrl), [config.publicUrl]);
  const state = status.tunnel.state;
  const active = state === "running" || state === "starting";
  const editingToken = !config.hasTunnelToken || replacing;

  const saveToken = async () => {
    if (await onSave({ tunnelToken: token.trim() })) {
      setToken("");
      setReplacing(false);
    }
  };

  return (
    <div
      data-team-tunnel
      className="flex flex-col gap-3 rounded-xl border border-stroke px-4 py-4 text-[12px]"
    >
      <div className="flex items-center gap-2">
        <span className="text-[13px] font-semibold text-content">Kalıcı Cloudflare Tunnel</span>
        <span data-tunnel-state={state} className={`rounded-full px-2 py-0.5 text-[11px] ${STATE_TONE[state]}`}>
          {STATE_LABEL[state]}
        </span>
        <span className="flex-1" />
        <button
          className={button}
          disabled={busy || (!active && (!config.hasTunnelToken || !status.tunnel.installed))}
          onClick={onToggleTunnel}
        >
          {active ? "Durdur" : "Başlat"}
        </button>
      </div>
      {status.tunnel.error ? <div className="text-red-400">{status.tunnel.error}</div> : null}
      {!status.tunnel.installed ? (
        <div className="text-amber-500">
          cloudflared kurulu değil. Terminalde: <code>brew install cloudflared</code>
        </div>
      ) : (
        <div className="text-content/45">cloudflared kurulu.</div>
      )}
      <label className="flex flex-col gap-1">
        <span className="text-content/60">Yerel servis adresi (Cloudflare Public Hostname buraya yönlenmeli)</span>
        <div className="flex items-center gap-2">
          <code className="min-w-0 flex-1 truncate rounded-md bg-content/5 px-2 py-1.5">{status.tunnelService}</code>
          <button className={button} onClick={() => onCopy("service", status.tunnelService)}>
            {copied === "service" ? "Kopyalandı" : "Kopyala"}
          </button>
        </div>
      </label>
      <label className="flex flex-col gap-1">
        <span className="text-content/60">Genel adres</span>
        <div className="flex items-center gap-2">
          <input
            aria-label="Genel adres"
            className={field}
            placeholder="https://ekip.example.com"
            value={publicUrl}
            onChange={(event) => setPublicUrl(event.target.value)}
          />
          <button
            className={button}
            disabled={busy || publicUrl.trim() === config.publicUrl}
            onClick={() => void onSave({ publicUrl: publicUrl.trim() })}
          >
            Kaydet
          </button>
        </div>
      </label>
      <div className="flex flex-col gap-1">
        <span className="text-content/60">Cloudflare Tunnel token</span>
        {editingToken ? (
          <div className="flex items-center gap-2">
            <input
              aria-label="Tunnel token"
              type="password"
              autoComplete="off"
              className={field}
              placeholder="eyJ…"
              value={token}
              onChange={(event) => setToken(event.target.value)}
            />
            <button className={button} disabled={busy || !token.trim()} onClick={() => void saveToken()}>
              Kaydet
            </button>
            {replacing ? (
              <button className={button} onClick={() => setReplacing(false)}>
                Vazgeç
              </button>
            ) : null}
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <span data-token-saved className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] text-emerald-500">
              Kayıtlı
            </span>
            <span className="flex-1" />
            <button className={button} disabled={busy} onClick={() => setReplacing(true)}>
              Değiştir
            </button>
            <button className={button} disabled={busy} onClick={() => void onSave({ clearTunnelToken: true })}>
              Sil
            </button>
          </div>
        )}
      </div>
      <label className="flex items-center gap-2 text-content/70">
        <input
          type="checkbox"
          checked={config.autoStartTunnel}
          disabled={busy}
          onChange={(event) => void onSave({ autoStartTunnel: event.target.checked })}
        />
        Irgatos açılınca tüneli otomatik başlat
      </label>
      <ol className="list-decimal space-y-1 pl-4 text-content/45">
        <li>Cloudflare Zero Trust › Networks › Tunnels'da bir tünel oluşturun ve token'ı buraya yapıştırın.</li>
        <li>Tünele bir Public Hostname ekleyin (ör. ekip.example.com) ve servisi yukarıdaki yerel adrese yönlendirin.</li>
        <li>Genel adresi kaydedin, tüneli başlatın; personel bağlantısı ve kodlarını aşağıdan paylaşın.</li>
      </ol>
    </div>
  );
}
