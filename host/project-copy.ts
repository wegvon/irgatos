import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, posix } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** Copies a desktop project onto this host: a Git clone/update, or a
 * chunked `.tar.gz` upload (project files, or only its `.env` files). */
export type CopyOutcome =
  | "cloned"
  | "updated"
  | "uploaded"
  | "dirty"
  | "cloneFailed";
export type CopyResult<P> = { project?: P; outcome: CopyOutcome; message?: string };

export const MAX_COPY_ARCHIVE_BYTES = 1024 * 1024 * 1024;
const MAX_CHUNK_BYTES = 3 * 1024 * 1024;
const TRANSFER_TTL_MS = 10 * 60_000;
const GIT_TIMEOUT_MS = 15 * 60_000;
const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
};

export const DIRTY_MESSAGES = {
  notEmpty:
    "The folder already exists and is not empty, so nothing was copied over it.",
  notRepo:
    "The folder already exists and is not a Git repository, so it was left unchanged.",
  changes:
    "The folder on this machine has uncommitted changes, so it was left unchanged.",
  fetch:
    "Could not fetch from the remote on this machine (no access?), so the folder was left unchanged.",
  diverged:
    "The folder's history has diverged and cannot fast-forward, so it was left unchanged.",
} as const;

function checkTarget(parentDir: unknown, name: unknown): string {
  if (
    typeof parentDir !== "string" ||
    !parentDir ||
    parentDir.length > 4096 ||
    parentDir.includes("\0") ||
    !isAbsolute(parentDir) ||
    parentDir.split(/[\\/]/).includes("..")
  )
    throw new Error("Choose an absolute destination folder");
  if (
    typeof name !== "string" ||
    !name ||
    name.length > 255 ||
    name === "." ||
    name === ".." ||
    /[\\/\0]/.test(name)
  )
    throw new Error("Invalid project folder name");
  return join(normalize(parentDir), name);
}

function checkRemoteUrl(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 2048 ||
    value.startsWith("-") ||
    /[\0-\x1f\x7f]/.test(value)
  )
    throw new Error("Invalid Git remote URL");
  return value;
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}

const git = (cwd: string, ...args: string[]) =>
  exec("git", args, { cwd, env: GIT_ENV, timeout: GIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
const succeeds = (promise: Promise<unknown>) => promise.then(() => true, () => false);

async function isDirtyRepo(dest: string): Promise<boolean> {
  const { stdout } = await git(dest, "status", "--porcelain");
  return stdout.trim().length > 0;
}

/** Fast-forwards an existing clone; never resets or overwrites local work. */
async function updateClone(dest: string): Promise<{ outcome: CopyOutcome; message?: string }> {
  if (!(await succeeds(git(dest, "rev-parse", "--is-inside-work-tree"))))
    return { outcome: "dirty", message: DIRTY_MESSAGES.notRepo };
  if (await isDirtyRepo(dest)) return { outcome: "dirty", message: DIRTY_MESSAGES.changes };
  if (!(await succeeds(git(dest, "fetch", "--quiet"))))
    return { outcome: "dirty", message: DIRTY_MESSAGES.fetch };
  if (!(await succeeds(git(dest, "pull", "--ff-only", "--quiet"))))
    return { outcome: "dirty", message: DIRTY_MESSAGES.diverged };
  return { outcome: "updated" };
}

/** `.env` files are unpacked into an owner-only (0700) folder inside `dest`,
 * locked to 0600 there, then moved into place: never readable by others. */
async function placeEnvFiles(file: string, members: string[], dest: string): Promise<void> {
  const staging = await mkdtemp(join(dest, ".irgat-env-"));
  try {
    await exec("tar", ["-xzf", file, "--no-same-owner", "-C", staging]);
    for (const member of members) {
      const from = join(staging, member);
      if (!(await stat(from)).isFile()) continue;
      await chmod(from, 0o600);
      await mkdir(dirname(join(dest, member)), { recursive: true });
      await rename(from, join(dest, member));
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function copyGitProject<P>(
  params: Record<string, unknown>,
  openProject: (cwd: string) => Promise<P>,
): Promise<CopyResult<P>> {
  const dest = checkTarget(params.parentDir, params.name);
  const url = checkRemoteUrl(params.remoteUrl);
  const branch = typeof params.branch === "string" ? params.branch : "";
  if (branch && (branch.startsWith("-") || /[\0-\x20\x7f~^:?*[\\]/.test(branch)))
    throw new Error("Invalid branch name");
  // An empty folder is free to clone into.
  if ((await readdir(dest).catch(() => null))?.length === 0) await rm(dest, { recursive: true });
  if (await exists(dest)) {
    const result = await updateClone(dest);
    return { ...result, project: await openProject(dest) };
  }
  const parent = dirname(dest);
  await mkdir(parent, { recursive: true });
  const hasBranch =
    branch !== "" &&
    (await succeeds(git(parent, "ls-remote", "--exit-code", "--heads", url, `refs/heads/${branch}`)));
  const cloned = await succeeds(
    git(parent, "clone", "--quiet", ...(hasBranch ? ["--branch", branch] : []), "--", url, dest),
  );
  if (!cloned) {
    // Leave nothing half-cloned behind, so the desktop can upload instead.
    await rm(dest, { recursive: true, force: true });
    return { outcome: "cloneFailed" };
  }
  return { outcome: "cloned", project: await openProject(dest) };
}

type Transfer = {
  file: string;
  dir: string;
  dest: string;
  mode: "project" | "env";
  size: number;
  received: number;
  timer: ReturnType<typeof setTimeout>;
};

/** Inside the project: relative, no `..` segment, no NUL. */
const inside = (path: string) =>
  path !== "" && !isAbsolute(path) && !path.includes("\0") && !path.split(/[\\/]/).includes("..");

/** Validates every member from the archive's listing before anything is
 * extracted: paths stay inside, links point inside, and no member is written
 * through a link. Returns the member names. */
async function checkArchive(file: string): Promise<string[]> {
  const big = { maxBuffer: 64 * 1024 * 1024 };
  const names = (await exec("tar", ["-tzf", file], big)).stdout.split("\n").filter(Boolean);
  const verbose = (await exec("tar", ["-tvzf", file], big)).stdout.split("\n").filter(Boolean);
  if (names.length !== verbose.length) throw new Error("The archive listing could not be read");
  const links = new Set<string>();
  names.forEach((name, index) => {
    if (!inside(name)) throw new Error("The archive contains a path outside the project");
    const line = verbose[index];
    const type = line[0];
    if (type === "l" || type === "h") {
      const marker = type === "l" ? ` ${name} -> ` : ` ${name} link to `;
      const at = line.lastIndexOf(marker);
      if (at < 0) throw new Error("The archive listing could not be read");
      const target = line.slice(at + marker.length);
      // Symlinks resolve from their own folder; hard links name another member.
      const resolved = type === "l" ? posix.normalize(posix.join(posix.dirname(name), target)) : target;
      if (isAbsolute(target) || !inside(resolved))
        throw new Error("The archive contains a link outside the project");
      if (type === "l") links.add(name.replace(/\/+$/, ""));
    } else if (type !== "-" && type !== "d") {
      throw new Error("The archive contains an unsupported file type");
    }
  });
  for (const name of names) {
    const parts = name.replace(/\/+$/, "").split("/");
    for (let i = 1; i < parts.length; i++)
      if (links.has(parts.slice(0, i).join("/")))
        throw new Error("The archive writes through a link");
  }
  return names;
}

export class ProjectCopies {
  private transfers = new Map<string, Transfer>();

  private drop(id: string) {
    const transfer = this.transfers.get(id);
    if (!transfer) return;
    clearTimeout(transfer.timer);
    this.transfers.delete(id);
    void rm(transfer.dir, { recursive: true, force: true });
  }

  private touch(id: string, transfer: Transfer) {
    clearTimeout(transfer.timer);
    transfer.timer = setTimeout(() => this.drop(id), TRANSFER_TTL_MS);
    transfer.timer.unref?.();
  }

  async begin(params: Record<string, unknown>): Promise<{ transfer: string }> {
    const dest = checkTarget(params.parentDir, params.name);
    const mode = params.mode === "env" ? "env" : "project";
    const size = params.size;
    if (!Number.isSafeInteger(size) || Number(size) <= 0 || Number(size) > MAX_COPY_ARCHIVE_BYTES)
      throw new Error("Invalid archive size");
    const dir = await mkdtemp(join(tmpdir(), "irgat-copy-"));
    const file = join(dir, "archive.tar.gz");
    await (await open(file, "w", 0o600)).close();
    const id = randomUUID();
    const transfer: Transfer = {
      file,
      dir,
      dest,
      mode,
      size: Number(size),
      received: 0,
      timer: setTimeout(() => {}, 0),
    };
    this.transfers.set(id, transfer);
    this.touch(id, transfer);
    return { transfer: id };
  }

  /** An offset makes a repeated chunk safe when its response was lost. */
  async chunk(params: Record<string, unknown>): Promise<{ offset: number }> {
    const id = String(params.transfer ?? "");
    const transfer = this.transfers.get(id);
    if (!transfer) throw new Error("Upload expired; start the copy again");
    const { offset, data } = params;
    if (
      !Number.isSafeInteger(offset) ||
      typeof data !== "string" ||
      data.length > Math.ceil(MAX_CHUNK_BYTES / 3) * 4 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(data)
    )
      throw new Error("Invalid archive chunk");
    const bytes = Buffer.from(data, "base64");
    if (Number(offset) + bytes.length > transfer.size) throw new Error("Invalid archive chunk size");
    if (Number(offset) < transfer.received && Number(offset) + bytes.length <= transfer.received)
      return { offset: transfer.received };
    if (Number(offset) !== transfer.received) throw new Error("Archive chunks are out of order");
    const handle = await open(transfer.file, "r+");
    try {
      await handle.write(bytes, 0, bytes.length, transfer.received);
    } finally {
      await handle.close();
    }
    transfer.received += bytes.length;
    this.touch(id, transfer);
    return { offset: transfer.received };
  }

  async finish<P>(
    params: Record<string, unknown>,
    openProject: (cwd: string) => Promise<P>,
  ): Promise<CopyResult<P>> {
    const id = String(params.transfer ?? "");
    const transfer = this.transfers.get(id);
    if (!transfer) throw new Error("Upload expired; start the copy again");
    if (transfer.received !== transfer.size) throw new Error("Archive upload is incomplete");
    try {
      const { dest, mode, file } = transfer;
      const existed = await exists(dest);
      // Project files only go into a missing or empty folder: never over
      // someone's files or an existing clone (which `copyGit` updates instead).
      if (mode === "project" && existed && (await readdir(dest).catch(() => [])).length > 0)
        return { outcome: "dirty", message: DIRTY_MESSAGES.notEmpty, project: await openProject(dest) };
      const members = await checkArchive(file);
      await mkdir(dest, { recursive: true });
      if (mode === "env") await placeEnvFiles(file, members, dest);
      else await exec("tar", ["-xzf", file, "--no-same-owner", "-C", dest]);
      return {
        outcome: mode === "env" || existed ? "updated" : "uploaded",
        project: await openProject(dest),
      };
    } finally {
      this.drop(id);
    }
  }
}
