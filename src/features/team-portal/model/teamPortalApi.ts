import { invoke } from "@tauri-apps/api/core";
import type { TeamAccessLevel, TeamApprovalPolicy } from "./teamPortalSessionStore";

export type TunnelState = "stopped" | "starting" | "running" | "error";

export type TeamPortalStatus = {
  enabled: boolean;
  running: boolean;
  port: number;
  localUrl: string;
  publicUrl: string;
  error: string | null;
  hasTunnelToken: boolean;
  /** Where the Cloudflare Public Hostname must point. */
  tunnelService: string;
  tunnel: { state: TunnelState; error: string | null; installed: boolean };
  members: number;
  activeSessions: number;
  openStreams: number;
};

export type TeamPortalConfig = {
  enabled: boolean;
  port: number;
  publicUrl: string;
  autoStartTunnel: boolean;
  hasTunnelToken: boolean;
};

export type TeamPortalConfigInput = Partial<{
  enabled: boolean;
  port: number;
  publicUrl: string;
  autoStartTunnel: boolean;
  tunnelToken: string;
  clearTunnelToken: boolean;
}>;

export type TeamMember = {
  id: string;
  name: string;
  codeHint: string;
  allowedIrgatIds: string[];
  accessLevel: TeamAccessLevel;
  approvalPolicy: TeamApprovalPolicy;
  dailyMessageLimit: number;
  expiresAt: number | null;
  revoked: boolean;
  createdAt: number;
  lastSeenAt: number | null;
  messagesToday: number;
  messagesTodayDate: string;
  sessionIds: string[];
};

export type TeamMemberInput = {
  name: string;
  allowedIrgatIds: string[];
  accessLevel: TeamAccessLevel;
  approvalPolicy: TeamApprovalPolicy;
  dailyMessageLimit: number;
  expiresAt: number | null;
};

/** The plaintext code is only ever here, once. */
export type TeamMemberWithCode = { member: TeamMember; code: string };

export const teamPortalApi = {
  status: () => invoke<TeamPortalStatus>("team_portal_status"),
  config: () => invoke<TeamPortalConfig>("team_portal_config_get"),
  saveConfig: (input: TeamPortalConfigInput) =>
    invoke<TeamPortalConfig>("team_portal_config_save", { input }),
  start: () => invoke<TeamPortalStatus>("team_portal_start"),
  stop: () => invoke<TeamPortalStatus>("team_portal_stop"),
  startTunnel: () => invoke<TeamPortalStatus>("team_portal_tunnel_start"),
  stopTunnel: () => invoke<TeamPortalStatus>("team_portal_tunnel_stop"),
  members: () => invoke<TeamMember[]>("team_portal_members_list"),
  createMember: (input: TeamMemberInput) =>
    invoke<TeamMemberWithCode>("team_portal_member_create", { input }),
  updateMember: (id: string, input: TeamMemberInput) =>
    invoke<TeamMember>("team_portal_member_update", { id, input }),
  rotateCode: (id: string) => invoke<TeamMemberWithCode>("team_portal_member_rotate_code", { id }),
  revokeMember: (id: string) => invoke<TeamMember>("team_portal_member_revoke", { id }),
  deleteMember: (id: string) => invoke<void>("team_portal_member_delete", { id }),
};

/** Today's count, zero once the UTC day the quota counts against has moved on. */
export function messagesToday(member: TeamMember, now = Date.now()): number {
  return member.messagesTodayDate === new Date(now).toISOString().slice(0, 10)
    ? member.messagesToday
    : 0;
}

/** The link and the code, as Boss sends them to a staff member. */
export function inviteText(publicUrl: string, code: string): string {
  const url = publicUrl.trim().replace(/\/+$/, "");
  return url ? `${url}/\nErişim kodu: ${code}` : `Erişim kodu: ${code}`;
}
