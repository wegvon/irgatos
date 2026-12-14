import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { copyGitProject, ProjectCopies } from "./project-copy";

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "irgat-copy-test-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const open = async (cwd: string) => ({ cwd });
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd });

async function upload(copies: ProjectCopies, archive: string, parentDir: string, mode: "project" | "env") {
  const bytes = readFileSync(archive);
  const { transfer } = await copies.begin({ parentDir, name: "app", mode, size: bytes.length });
  await copies.chunk({ transfer, offset: 0, data: bytes.toString("base64") });
  // A retried chunk whose response was lost is accepted again.
  await copies.chunk({ transfer, offset: 0, data: bytes.toString("base64") });
  return copies.finish({ transfer }, open);
}

it("rejects destinations that escape the parent folder", async () => {
  const copies = new ProjectCopies();
  for (const [parentDir, name] of [["relative", "a"], ["/tmp/../etc", "a"], ["/tmp", ".."], ["/tmp", "a/b"]])
    await expect(copies.begin({ parentDir, name, size: 1 })).rejects.toThrow();
  await expect(
    copyGitProject({ parentDir: "/tmp", name: "a", remoteUrl: "--upload-pack=x" }, open),
  ).rejects.toThrow("Invalid Git remote URL");
});

it("clones, fast-forwards, and leaves a dirty clone alone", async () => {
  const origin = temp();
  git(origin, "init", "-q", "-b", "main");
  writeFileSync(join(origin, "a.txt"), "1");
  git(origin, "add", ".");
  git(origin, "commit", "-q", "-m", "one");
  const parentDir = join(temp(), "nested");
  const params = { parentDir, name: "app", remoteUrl: origin, branch: "main" };
  // An empty, pre-made folder is cloned into rather than reported.
  mkdirSync(join(parentDir, "app"), { recursive: true });
  expect((await copyGitProject(params, open)).outcome).toBe("cloned");
  writeFileSync(join(origin, "b.txt"), "2");
  git(origin, "add", ".");
  git(origin, "commit", "-q", "-m", "two");
  expect((await copyGitProject(params, open)).outcome).toBe("updated");
  writeFileSync(join(parentDir, "app", "a.txt"), "local");
  const dirty = await copyGitProject(params, open);
  expect(dirty.outcome).toBe("dirty");
  expect(dirty.project).toEqual({ cwd: join(parentDir, "app") });
  expect(readFileSync(join(parentDir, "app", "a.txt"), "utf8")).toBe("local");
  const failed = await copyGitProject({ ...params, name: "gone", remoteUrl: join(origin, "missing") }, open);
  expect(failed.outcome).toBe("cloneFailed");
});

it("extracts uploads, locks .env files and refuses escaping links", async () => {
  const source = temp();
  mkdirSync(join(source, "src"));
  writeFileSync(join(source, "src", "main.ts"), "x");
  writeFileSync(join(source, ".env"), "SECRET=1");
  const parentDir = temp();
  const archive = join(temp(), "a.tar.gz");
  execFileSync("tar", ["-czf", archive, "-C", source, "src"]);
  expect((await upload(new ProjectCopies(), archive, parentDir, "project")).outcome).toBe("uploaded");
  expect(readFileSync(join(parentDir, "app", "src", "main.ts"), "utf8")).toBe("x");
  execFileSync("tar", ["-czf", archive, "-C", source, ".env"]);
  expect((await upload(new ProjectCopies(), archive, parentDir, "env")).outcome).toBe("updated");
  expect(statSync(join(parentDir, "app", ".env")).mode & 0o777).toBe(0o600);
  // Nested ones too, and no staging folder is left behind.
  mkdirSync(join(source, "apps", "web"), { recursive: true });
  writeFileSync(join(source, "apps", "web", ".env.local"), "TOKEN=2");
  execFileSync("chmod", ["644", join(source, "apps", "web", ".env.local")]);
  execFileSync("tar", ["-czf", archive, "-C", source, ".env", "apps/web/.env.local"]);
  expect((await upload(new ProjectCopies(), archive, parentDir, "env")).outcome).toBe("updated");
  expect(statSync(join(parentDir, "app", "apps", "web", ".env.local")).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(parentDir, "app", "apps", "web", ".env.local"), "utf8")).toBe("TOKEN=2");
  expect(readdirSync(join(parentDir, "app")).some((name) => name.startsWith(".irgat-env-"))).toBe(false);
  // A second project upload never writes over the now non-empty folder.
  execFileSync("tar", ["-czf", archive, "-C", source, "src"]);
  writeFileSync(join(parentDir, "app", "src", "main.ts"), "theirs");
  const again = await upload(new ProjectCopies(), archive, parentDir, "project");
  expect(again.outcome).toBe("dirty");
  expect(readFileSync(join(parentDir, "app", "src", "main.ts"), "utf8")).toBe("theirs");
  // Nor over an existing clean clone: only `copyGit` may update one.
  const cloneParent = temp();
  mkdirSync(join(cloneParent, "app"));
  git(join(cloneParent, "app"), "init", "-q");
  const refused = await upload(new ProjectCopies(), archive, cloneParent, "project");
  expect(refused.outcome).toBe("dirty");
  expect(existsSync(join(cloneParent, "app", "src"))).toBe(false);

  symlinkSync("/etc/hosts", join(source, "escape"));
  execFileSync("tar", ["-czf", archive, "-C", source, "escape"]);
  await expect(upload(new ProjectCopies(), archive, temp(), "project")).rejects.toThrow("outside");

  // A member written through an (inside-pointing) link is refused before extraction.
  const first = temp();
  const second = temp();
  mkdirSync(join(first, "real"));
  symlinkSync("real", join(first, "lnk"));
  mkdirSync(join(second, "lnk"));
  writeFileSync(join(second, "lnk", "f"), "x");
  const plain = join(temp(), "a.tar");
  execFileSync("tar", ["-cf", plain, "-C", first, "real", "lnk"]);
  execFileSync("tar", ["-rf", plain, "-C", second, "lnk/f"]);
  execFileSync("gzip", ["-f", plain]);
  const target = temp();
  await expect(upload(new ProjectCopies(), `${plain}.gz`, target, "project")).rejects.toThrow(
    "through a link",
  );
  expect(existsSync(join(target, "app"))).toBe(false);
});
