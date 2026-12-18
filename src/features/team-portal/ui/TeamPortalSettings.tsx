import { useCallback, useEffect, useState } from "react";
import { irgatLook, listIrgats } from "../../irgats/model/irgat";
import {
  inviteText,
  teamPortalApi,
  type TeamMember,
  type TeamMemberInput,
  type TeamMemberWithCode,
  type TeamPortalConfig,
  type TeamPortalConfigInput,
  type TeamPortalStatus,
} from "../model/teamPortalApi";
import { syncStaffMembers } from "../model/teamPortalSessionStore";
import { StaffForm } from "./StaffForm";
import { StaffList } from "./StaffList";
import { button, TunnelCard } from "./TunnelCard";

const STATUS_POLL_MS = 3_000;

/** Settings → Connections: the staff web portal behind Boss's Cloudflare Tunnel. */
export function TeamPortalSettings() {
  const [status, setStatus] = useState<TeamPortalStatus | null>(null);
  const [config, setConfig] = useState<TeamPortalConfig | null>(null);
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [form, setForm] = useState<"new" | TeamMember | null>(null);
  const [revealed, setRevealed] = useState<TeamMemberWithCode | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  const irgats = listIrgats().map((irgat) => ({ id: irgat.id, name: irgatLook(irgat).name }));

  const showMembers = useCallback((list: TeamMember[]) => {
    const members = Array.isArray(list) ? list : [];
    setMembers(members);
    syncStaffMembers(members);
  }, []);

  useEffect(() => {
    let live = true;
    Promise.all([teamPortalApi.status(), teamPortalApi.config(), teamPortalApi.members()])
      .then(([nextStatus, nextConfig, list]) => {
        if (!live) return;
        setStatus(nextStatus);
        setConfig(nextConfig);
        showMembers(list);
      })
      .catch((e) => live && setError(String(e)));
    const poll = window.setInterval(() => {
      void teamPortalApi.status().then((next) => live && setStatus(next)).catch(() => {});
    }, STATUS_POLL_MS);
    return () => {
      live = false;
      window.clearInterval(poll);
    };
  }, [showMembers]);

  /** Runs one change; refreshes what it may have touched. False when it failed. */
  const run = async (work: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError("");
    try {
      await work();
      const [nextStatus, nextConfig, list] = await Promise.all([
        teamPortalApi.status(),
        teamPortalApi.config(),
        teamPortalApi.members(),
      ]);
      setStatus(nextStatus);
      setConfig(nextConfig);
      showMembers(list);
      return true;
    } catch (e) {
      setError(String(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const copy = async (label: string, value: string) => {
    await navigator.clipboard.writeText(value);
    setCopied(label);
    window.setTimeout(() => setCopied(""), 1500);
  };

  const save = (input: TeamPortalConfigInput) => run(() => teamPortalApi.saveConfig(input));
  const submit = (input: TeamMemberInput) =>
    void run(async () => {
      if (form === "new") setRevealed(await teamPortalApi.createMember(input));
      else if (form) await teamPortalApi.updateMember(form.id, input);
      setForm(null);
    });
  const tunnelActive = status?.tunnel.state === "running" || status?.tunnel.state === "starting";

  return (
    <div data-setting-id="team-access" className="mt-8 flex flex-col gap-3 border-t border-stroke pt-6">
      <div className="flex items-end justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-[13px] font-semibold text-content">Team Access (Ekip Erişimi)</h2>
          <p className="mt-1 text-[12px] leading-relaxed text-content/45">
            Personeliniz, verdiğiniz Irgatlarla kendi sohbetlerinde konuşur; kendi kodlarıyla,
            kalıcı Cloudflare Tunnel adresinizden. Ana sohbetleriniz, Kasa ve diğer projeleriniz
            onlara kapalıdır.
          </p>
        </div>
        <button
          className={`${button} shrink-0`}
          disabled={busy || !status}
          onClick={() => void run(status?.enabled ? teamPortalApi.stop : teamPortalApi.start)}
        >
          {status?.enabled ? "Kapat" : "Aç"}
        </button>
      </div>
      {status?.enabled ? (
        <div className="text-[12px] text-content/60">
          {status.running
            ? `Çalışıyor: ${status.localUrl} · ${status.activeSessions} oturum · ${status.openStreams} canlı bağlantı`
            : "Çalışmıyor."}
        </div>
      ) : null}
      {status?.tunnel && config ? (
        <TunnelCard
          status={status}
          config={config}
          busy={busy}
          copied={copied}
          onCopy={(label, value) => void copy(label, value)}
          onSave={save}
          onToggleTunnel={() =>
            void run(tunnelActive ? teamPortalApi.stopTunnel : teamPortalApi.startTunnel)
          }
        />
      ) : null}
      {revealed ? (
        <div data-code-reveal className="flex flex-col gap-2 rounded-xl border border-accent/40 bg-accent/10 px-4 py-3 text-[12px]">
          <div className="text-content">
            <b>{revealed.member.name}</b> için erişim kodu. Sadece şimdi gösterilir:
          </div>
          <code data-code className="rounded-md bg-content/5 px-2 py-1.5 text-[14px] tracking-wider">
            {revealed.code}
          </code>
          <div className="flex flex-wrap justify-end gap-2">
            <button className={button} onClick={() => void copy("code", revealed.code)}>
              {copied === "code" ? "Kopyalandı" : "Kodu kopyala"}
            </button>
            <button
              className={button}
              onClick={() => void copy("invite", inviteText(config?.publicUrl ?? "", revealed.code))}
            >
              {copied === "invite" ? "Kopyalandı" : "Bağlantı + kodu kopyala"}
            </button>
            <button className={button} onClick={() => setRevealed(null)}>
              Tamam
            </button>
          </div>
        </div>
      ) : null}
      <div className="mt-2 flex items-center justify-between">
        <h3 className="text-[13px] font-semibold text-content">Personel Erişimleri</h3>
        {form ? null : (
          <button className={button} disabled={busy} onClick={() => setForm("new")}>
            Personel ekle
          </button>
        )}
      </div>
      {form ? (
        <StaffForm
          key={form === "new" ? "new" : form.id}
          irgats={irgats}
          member={form === "new" ? undefined : form}
          busy={busy}
          onSubmit={submit}
          onCancel={() => setForm(null)}
        />
      ) : null}
      <StaffList
        members={members}
        irgats={irgats}
        busy={busy}
        onEdit={setForm}
        onRotate={(member) =>
          void run(async () => setRevealed(await teamPortalApi.rotateCode(member.id)))
        }
        onRevoke={(member) => void run(() => teamPortalApi.revokeMember(member.id))}
        onDelete={(member) => {
          if (window.confirm(`${member.name} silinsin mi? Kodu hemen geçersiz olur.`))
            void run(() => teamPortalApi.deleteMember(member.id));
        }}
      />
      {status?.error || error ? (
        <div className="text-[12px] text-red-400">{status?.error || error}</div>
      ) : null}
    </div>
  );
}
