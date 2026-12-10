import { invoke } from "@tauri-apps/api/core";
import type { Block } from "../../sessions/model/session";
import { irgatSessionIds, type Irgat } from "./irgat";

/**
 * What an Irgat's sessions may reach. Rust enforces it on every app action
 * (code search, boards, notes, ideas, Feed, tools, the vault, mail); the
 * page keeps it in sync. A chat that belongs to no Irgat has no scope and
 * works as it always did.
 */
export type IrgatScope = {
  irgatId: string;
  /** Asistan, the main Irgat that coordinates every project. */
  isChief: boolean;
  projects: string[];
  /** tools.* and servers.*: every server and account the user has. */
  allowTools: boolean;
  /** feed.*; the Feed's collector is allowed by Rust on its own. */
  allowFeed: boolean;
};

/**
 * The chief reaches everything. An ops Irgat with no projects keeps the
 * server tools it is for; a project specialist does without them.
 */
export function irgatScopeOf(
  irgat: Pick<Irgat, "id" | "projects">,
  chiefId: string | undefined,
): IrgatScope {
  const isChief = !!chiefId && irgat.id === chiefId;
  return {
    irgatId: irgat.id,
    isChief,
    projects: [...irgat.projects],
    allowTools: isChief || irgat.projects.length === 0,
    allowFeed: isChief,
  };
}

const inTauri = () =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** Every Irgat and the chats it owns, whenever the roster changes. */
export async function syncIrgatScopes(
  irgats: readonly Irgat[],
  chiefId: string | undefined,
): Promise<void> {
  if (!inTauri()) return;
  const entries = irgats.map((irgat) => ({
    ...irgatScopeOf(irgat, chiefId),
    sessionIds: irgatSessionIds(irgat),
  }));
  await invoke("irgat_scope_sync", { entries });
}

/**
 * Binds a session to its Irgat right before its turn: a habit run, a task,
 * a group seat or a chat the Irgat started.
 */
export async function bindIrgatSessionScope(
  sessionId: string,
  irgat: Pick<Irgat, "id" | "projects">,
  chiefId: string | undefined,
): Promise<void> {
  if (!inTauri()) return;
  await invoke("irgat_scope_set_session", {
    sessionId,
    scope: { ...irgatScopeOf(irgat, chiefId), updatedAtMs: 0 },
  });
}

/** Forgets a session that is gone: a finished seat, a deleted chat. */
export async function removeIrgatSessionScope(sessionId: string): Promise<void> {
  if (!inTauri()) return;
  await invoke("irgat_scope_remove_session", { sessionId });
}

/** A path with no trailing slash and `.`/`..` resolved, for comparing. */
function normalizedPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.trim().split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`.toLowerCase();
}

/** `path` is one of `roots` or inside one, without case (macOS folders). */
export function withinProjects(path: string, roots: readonly string[]): boolean {
  if (!path.trim().startsWith("/")) return false;
  const key = normalizedPath(path);
  return roots.some((root) => {
    if (!root.trim().startsWith("/")) return false;
    const base = normalizedPath(root);
    return base !== "/" && (key === base || key.startsWith(`${base}/`));
  });
}

/** Scratch folders any agent may use. */
const SCRATCH_ROOTS = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders"];

/**
 * Whether a project specialist's step touches a path outside its projects,
 * its own workspace and the scratch folders: another project, or anything
 * else on the Mac. Relative paths are inside the project it runs in. An
 * Irgat with no projects is an ops Irgat, and is not limited here.
 */
export function outsideAssignedProjects(
  paths: readonly string[],
  assignedProjects: readonly string[],
  ownWorkspaceDir?: string,
): boolean {
  if (!assignedProjects.length) return false;
  const roots = [
    ...assignedProjects,
    ...(ownWorkspaceDir ? [ownWorkspaceDir] : []),
    ...SCRATCH_ROOTS,
  ];
  return paths.some((path) => {
    const trimmed = path.trim();
    if (trimmed.startsWith("~")) return true;
    return trimmed.startsWith("/") && !withinProjects(trimmed, roots);
  });
}

/** The projects a step runs against, as the habit and rule checks see them. */
export type IrgatPathScope = {
  assignedProjects?: readonly string[];
  ownWorkspace?: string;
  isChief?: boolean;
};

/** The files a step names, as its agent reported them. */
export function stepPaths(block: Block): string[] {
  if (block.tool?.paths?.length) return block.tool.paths;
  return block.tool?.preview?.path ? [block.tool.preview.path] : [];
}

/** Whether a step leaves the projects a non-chief Irgat was given. */
export function stepOutsideScope(block: Block, scope: IrgatPathScope | undefined): boolean {
  if (!scope || scope.isChief) return false;
  return outsideAssignedProjects(
    stepPaths(block),
    scope.assignedProjects ?? [],
    scope.ownWorkspace,
  );
}
