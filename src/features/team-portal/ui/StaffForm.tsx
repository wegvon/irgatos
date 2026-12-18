import { useState } from "react";
import type { TeamMember, TeamMemberInput } from "../model/teamPortalApi";
import { button, field } from "./TunnelCard";

export type IrgatOption = { id: string; name: string };

/** `YYYY-MM-DD` for a date input: the local day before the stored midnight. */
export function dateValue(at: number | null): string {
  if (!at) return "";
  const end = new Date(at);
  // Calendar arithmetic, not 24h, so a DST change never shifts the day.
  const date = new Date(end.getFullYear(), end.getMonth(), end.getDate() - 1);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The end of the chosen day: access lasts through it. */
export function expiresAt(value: string): number | null {
  if (!value) return null;
  const [year, month, day] = value.split("-").map(Number);
  return new Date(year!, month! - 1, day! + 1).getTime();
}

type Props = {
  irgats: readonly IrgatOption[];
  member?: TeamMember;
  busy: boolean;
  onSubmit: (input: TeamMemberInput) => void;
  onCancel: () => void;
};

/** Add or edit one staff member's access. */
export function StaffForm({ irgats, member, busy, onSubmit, onCancel }: Props) {
  const [name, setName] = useState(member?.name ?? "");
  const [allowed, setAllowed] = useState<string[]>(member?.allowedIrgatIds ?? []);
  const [accessLevel, setAccessLevel] = useState(member?.accessLevel ?? "read_only");
  const [approvalPolicy, setApprovalPolicy] = useState(member?.approvalPolicy ?? "ask_boss");
  const [limit, setLimit] = useState(String(member?.dailyMessageLimit ?? 50));
  const [expiry, setExpiry] = useState(dateValue(member?.expiresAt ?? null));
  const dailyMessageLimit = Math.max(0, Math.floor(Number(limit) || 0));

  const toggle = (id: string) =>
    setAllowed((current) =>
      current.includes(id) ? current.filter((known) => known !== id) : [...current, id],
    );

  return (
    <form
      data-staff-form
      className="flex flex-col gap-3 rounded-xl border border-stroke px-4 py-4 text-[12px]"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit({
          name: name.trim(),
          allowedIrgatIds: allowed,
          accessLevel,
          approvalPolicy,
          dailyMessageLimit,
          expiresAt: expiresAt(expiry),
        });
      }}
    >
      <div className="text-[13px] font-semibold text-content">
        {member ? `${member.name} · Düzenle` : "Personel ekle"}
      </div>
      <label className="flex flex-col gap-1">
        <span className="text-content/60">Ad</span>
        <input aria-label="Ad" className={field} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
      </label>
      <fieldset className="flex flex-col gap-1">
        <legend className="mb-1 text-content/60">İzin verilen Irgatlar</legend>
        {irgats.length ? (
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {irgats.map((irgat) => (
              <label key={irgat.id} className="flex items-center gap-1.5 text-content/80">
                <input type="checkbox" checked={allowed.includes(irgat.id)} onChange={() => toggle(irgat.id)} />
                {irgat.name}
              </label>
            ))}
          </div>
        ) : (
          <span className="text-content/45">Henüz Irgat yok.</span>
        )}
      </fieldset>
      <div className="grid gap-3 @min-[560px]/settings:grid-cols-2">
        <label className="flex flex-col gap-1">
          <span className="text-content/60">Erişim seviyesi</span>
          <select
            aria-label="Erişim seviyesi"
            className={field}
            value={accessLevel}
            onChange={(e) => setAccessLevel(e.target.value === "standard" ? "standard" : "read_only")}
          >
            <option value="read_only">Sadece Bilgi / Okuma</option>
            <option value="standard">Standart İşler</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-content/60">Riskli onaylar</span>
          <select
            aria-label="Riskli onaylar"
            className={field}
            value={approvalPolicy}
            onChange={(e) => setApprovalPolicy(e.target.value === "auto_deny" ? "auto_deny" : "ask_boss")}
          >
            <option value="ask_boss">Boss'a Sor (Fleet/iPhone)</option>
            <option value="auto_deny">Otomatik Reddet</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-content/60">Günlük mesaj limiti (0 = limitsiz)</span>
          <input
            aria-label="Günlük mesaj limiti"
            type="number"
            min={0}
            className={field}
            value={limit}
            onChange={(e) => setLimit(e.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-content/60">Bitiş tarihi (isteğe bağlı)</span>
          <input aria-label="Bitiş tarihi" type="date" className={field} value={expiry} onChange={(e) => setExpiry(e.target.value)} />
        </label>
      </div>
      <div className="flex justify-end gap-2">
        <button type="button" className={button} onClick={onCancel}>
          Vazgeç
        </button>
        <button type="submit" className={button} disabled={busy || !name.trim()}>
          {member ? "Kaydet" : "Ekle"}
        </button>
      </div>
    </form>
  );
}
