import { messagesToday, type TeamMember } from "../model/teamPortalApi";
import type { IrgatOption } from "./StaffForm";
import { button } from "./TunnelCard";

const pill = "rounded-full px-2 py-0.5 text-[11px]";

type Props = {
  members: readonly TeamMember[];
  irgats: readonly IrgatOption[];
  busy: boolean;
  onEdit: (member: TeamMember) => void;
  onRotate: (member: TeamMember) => void;
  onRevoke: (member: TeamMember) => void;
  onDelete: (member: TeamMember) => void;
};

/** One row per staff member: what they reach, today's use, and actions. */
export function StaffList({ members, irgats, busy, onEdit, onRotate, onRevoke, onDelete }: Props) {
  if (!members.length)
    return <div className="text-[12px] text-content/45">Henüz personel eklenmedi.</div>;
  const name = (id: string) => irgats.find((irgat) => irgat.id === id)?.name ?? id;
  const expired = (member: TeamMember) => !!member.expiresAt && member.expiresAt <= Date.now();
  return (
    <ul className="flex flex-col gap-2">
      {members.map((member) => (
        <li
          key={member.id}
          data-staff-member={member.id}
          className="flex flex-col gap-2 rounded-xl border border-stroke px-4 py-3 text-[12px]"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[13px] font-semibold text-content">{member.name}</span>
            {member.revoked ? (
              <span className={`${pill} bg-red-500/15 text-red-400`}>İptal edildi</span>
            ) : expired(member) ? (
              <span className={`${pill} bg-amber-500/15 text-amber-500`}>Süresi doldu</span>
            ) : null}
            <span className={`${pill} bg-content/8 text-content/70`}>
              {member.accessLevel === "standard" ? "Standart İşler" : "Sadece Bilgi / Okuma"}
            </span>
            <span className={`${pill} bg-content/8 text-content/70`}>
              {member.approvalPolicy === "auto_deny" ? "Otomatik Reddet" : "Boss'a Sor"}
            </span>
            <span className="flex-1" />
            <span data-usage className="text-content/55">
              {messagesToday(member)} / {member.dailyMessageLimit || "∞"} bugün
            </span>
            <code className="text-content/45">{member.codeHint}…</code>
          </div>
          <div className="flex flex-wrap gap-1">
            {member.allowedIrgatIds.length ? (
              member.allowedIrgatIds.map((id) => (
                <span key={id} className={`${pill} bg-accent/15 text-content/80`}>
                  {name(id)}
                </span>
              ))
            ) : (
              <span className="text-content/45">Irgat seçilmedi</span>
            )}
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <button className={button} disabled={busy} onClick={() => onEdit(member)}>
              Düzenle
            </button>
            <button className={button} disabled={busy} onClick={() => onRotate(member)}>
              Yeni kod
            </button>
            {member.revoked ? null : (
              <button className={button} disabled={busy} onClick={() => onRevoke(member)}>
                İptal et
              </button>
            )}
            <button className={button} disabled={busy} onClick={() => onDelete(member)}>
              Sil
            </button>
          </div>
        </li>
      ))}
    </ul>
  );
}
