import { execFile } from "node:child_process";
import { stat, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  type AnnotationRow,
  type ChecksRow,
  type DiffRow,
  ISSUE_THREAD_QUERY,
  type ItemRow,
  type JobRow,
  PR_THREAD_QUERY,
  REPLY_MUTATION,
  avatar,
  checkFromRow,
  checkState,
  commentUrl,
  itemFields,
  itemKind,
  itemNumber,
  repoSlug,
  text,
  threadFromJson,
  workItem,
} from "./github-inbox-rows";

const exec = promisify(execFile);
const MAX_DIFF_BYTES = 2 * 1024 * 1024;

/** Only the existing project-scoped Inbox operations, never caller-supplied argv. */
export const GITHUB_INBOX_COMMANDS = [
  "git_github_repo",
  "git_github_repositories",
  "git_github_work_items",
  "git_github_work_item",
  "git_github_work_item_details",
  "git_github_work_item_thread",
  "git_github_work_item_comment",
  "git_github_pr_action",
  "git_github_pr_diff",
  "git_github_pr_checks",
  "git_github_check_details",
] as const;
export type GithubInboxCommand = (typeof GITHUB_INBOX_COMMANDS)[number];


type ExecError = Error & { code?: string; stderr?: string; stdout?: string };
async function ghRaw(
  cwd: string,
  args: string[],
  allowEmpty = false,
): Promise<string> {
  // ENOENT from cwd and executable lookup otherwise looks identical to Node.
  const metadata = await stat(cwd).catch((error: Error) => {
    throw new Error(
      `Cannot access GitHub working directory '${cwd}': ${error.message}`,
    );
  });
  if (!metadata.isDirectory())
    throw new Error(`GitHub working directory '${cwd}' is not a directory.`);
  let output: string;
  try {
    output = (
      await exec("gh", args, {
        cwd,
        timeout: 30_000,
        maxBuffer: MAX_DIFF_BYTES,
        encoding: "utf8",
        env: {
          ...process.env,
          GH_PROMPT_DISABLED: "1",
          GIT_TERMINAL_PROMPT: "0",
          GH_PAGER: "cat",
          GIT_PAGER: "cat",
        },
      })
    ).stdout.trim();
  } catch (reason) {
    const error = reason as ExecError;
    if (error.code === "ENOENT") {
      // Recheck for a directory removed between stat and spawn.
      await stat(cwd).catch(() => {
        throw new Error(`Cannot access GitHub working directory '${cwd}'.`);
      });
      throw new Error("GitHub CLI (`gh`) is not installed on this machine.");
    }
    throw new Error(
      text(error.stderr) ||
        text(error.stdout) ||
        `Could not run GitHub CLI in '${cwd}': ${error.message}`,
    );
  }
  if (!output && !allowEmpty) throw new Error("gh returned no output");
  return output;
}

type RunGh = typeof ghRaw;
/** One shared backoff per Host, just as desktop webviews share Rust's backoff. */
export class GithubInbox {
  private backoff: { until: number; error: Error } | undefined;
  constructor(private readonly raw: RunGh = ghRaw) {}

  private async gh(
    cwd: string,
    args: string[],
    allowEmpty = false,
  ): Promise<string> {
    if (this.backoff && Date.now() < this.backoff.until)
      throw this.backoff.error;
    this.backoff = undefined;
    try {
      return await this.raw(cwd, args, allowEmpty);
    } catch (reason) {
      const error =
        reason instanceof Error ? reason : new Error(String(reason));
      const message = error.message.toLowerCase();
      const primary =
        message.includes("api rate limit") && message.includes("exceeded");
      const secondary =
        message.includes("secondary rate limit") ||
        message.includes("abuse detection");
      if ((primary || secondary) && !this.backoff) {
        this.backoff = { until: Date.now() + 60_000, error };
        if (primary && message.includes("graphql")) {
          try {
            const json = JSON.parse(
              await this.raw(cwd, [
                "api",
                "graphql",
                "-f",
                "query=query { rateLimit { remaining resetAt } }",
              ]),
            );
            const rate = json.data?.rateLimit;
            if (typeof rate?.remaining === "number" && rate.remaining >= 0) {
              if (rate.remaining > 0) this.backoff = undefined;
              else {
                const until = Date.parse(rate.resetAt) + 1_000;
                if (Number.isFinite(until))
                  this.backoff =
                    until > Date.now() ? { until, error } : undefined;
              }
            }
          } catch {
            /* Keep the one-minute fallback when reset lookup fails. */
          }
        }
      }
      throw error;
    }
  }

  async run(
    command: GithubInboxCommand,
    cwd: string,
    input: Record<string, unknown>,
  ): Promise<unknown> {
    if (
      command === "git_github_repo" ||
      command === "git_github_repositories"
    ) {
      const view = JSON.parse(
        await this.gh(cwd, [
          "repo",
          "view",
          "--json",
          command === "git_github_repo"
            ? "nameWithOwner"
            : "nameWithOwner,parent",
        ]),
      );
      const repo = repoSlug(view.nameWithOwner);
      if (command === "git_github_repo") return repo;
      const repos = [repo];
      if (view.parent) {
        const parent = repoSlug(
          `${view.parent.owner.login}/${view.parent.name}`,
        );
        if (repo.toLowerCase() !== parent.toLowerCase()) repos.push(parent);
      }
      return repos;
    }
    const repo = repoSlug(input.repo);
    if (command === "git_github_check_details")
      return this.checkDetails(cwd, repo, input.jobId);
    if (command === "git_github_work_items") {
      const kind = itemKind(input.kind);
      const limit =
        typeof input.limit === "number" && Number.isFinite(input.limit)
          ? Math.min(100, Math.max(1, Math.floor(input.limit)))
          : 40;
      const args = [
        kind,
        "list",
        "--state",
        text(input.state).toLowerCase() === "all" ? "all" : "open",
        "--limit",
        String(limit),
        "--repo",
        repo,
        "--json",
        itemFields(kind),
      ];
      if (input.assignedToMe === true) args.push("--assignee", "@me");
      if (text(input.search)) args.push("--search", text(input.search));
      return (JSON.parse(await this.gh(cwd, args)) as ItemRow[]).map((row) =>
        workItem(row, repo, kind),
      );
    }
    const number = itemNumber(input.number);
    if (command === "git_github_pr_checks") {
      const row = JSON.parse(
        await this.gh(cwd, [
          "pr",
          "view",
          number,
          "--repo",
          repo,
          "--json",
          "headRefOid,statusCheckRollup",
        ]),
      ) as ChecksRow;
      if (!text(row.headRefOid))
        throw new Error("Pull request is missing head commit");
      return {
        headOid: row.headRefOid.trim(),
        checks: (row.statusCheckRollup ?? []).map(checkFromRow),
      };
    }
    if (command === "git_github_pr_diff")
      return this.diff(cwd, repo, number, input.fullContext === true);
    if (command === "git_github_pr_action") {
      const actions: Record<string, string[]> = {
        merge: ["merge", "--merge"],
        squash: ["merge", "--squash"],
        rebase: ["merge", "--rebase"],
        draft: ["ready", "--undo"],
        ready: ["ready"],
        close: ["close"],
        reopen: ["reopen"],
      };
      const action = actions[text(input.action)];
      if (!action || !Object.hasOwn(actions, text(input.action)))
        throw new Error("Unknown GitHub pull request action");
      await this.gh(
        cwd,
        ["pr", action[0], number, "--repo", repo, ...action.slice(1)],
        true,
      );
      return this.viewItem(cwd, repo, "pr", number);
    }
    const kind = itemKind(input.kind);
    switch (command) {
      case "git_github_work_item":
        return this.viewItem(cwd, repo, kind, number);
      case "git_github_work_item_details": {
        const row = JSON.parse(
          await this.gh(cwd, [
            kind,
            "view",
            number,
            "--repo",
            repo,
            "--json",
            kind === "pr"
              ? "body,author,baseRefName,headRefName,reviewDecision"
              : "body,author",
          ]),
        );
        return {
          body: row.body ?? "",
          author: row.author?.login ?? "",
          authorAvatarUrl: avatar(row.author?.login),
          baseRefName: row.baseRefName ?? "",
          headRefName: row.headRefName ?? "",
          reviewDecision: row.reviewDecision ?? "",
        };
      }
      case "git_github_work_item_thread": {
        const [owner, name] = repo.split("/");
        const json = await this.gh(cwd, [
          "api",
          "graphql",
          "-f",
          `query=${kind === "pr" ? PR_THREAD_QUERY : ISSUE_THREAD_QUERY}`,
          "-F",
          `owner=${owner}`,
          "-F",
          `name=${name}`,
          "-F",
          `number=${number}`,
        ]);
        return threadFromJson(json, kind);
      }
      case "git_github_work_item_comment":
        return this.comment(
          cwd,
          repo,
          kind,
          number,
          input.body,
          input.inReplyTo,
        );
      default:
        throw new Error("Unsupported workspace command");
    }
  }

  private async viewItem(
    cwd: string,
    repo: string,
    kind: "issue" | "pr",
    number: string,
  ) {
    return workItem(
      JSON.parse(
        await this.gh(cwd, [
          kind,
          "view",
          number,
          "--repo",
          repo,
          "--json",
          itemFields(kind),
        ]),
      ),
      repo,
      kind,
    );
  }

  private async comment(
    cwd: string,
    repo: string,
    kind: string,
    number: string,
    body: unknown,
    reply: unknown,
  ) {
    const content = text(body),
      threadId = text(reply);
    if (!content) throw new Error("Comment cannot be empty");
    if (threadId && !/^[A-Za-z0-9_=-]{1,255}$/.test(threadId))
      throw new Error("Invalid review thread");
    const dir = await mkdtemp(join(tmpdir(), "irgat-comment-"));
    const path = join(dir, "body.md");
    try {
      await writeFile(path, content, { mode: 0o600 });
      if (threadId) {
        const response = JSON.parse(
          await this.gh(cwd, [
            "api",
            "graphql",
            "-f",
            `query=${REPLY_MUTATION}`,
            "-F",
            `threadId=${threadId}`,
            "-F",
            `body=@${path}`,
          ]),
        );
        if (response.errors?.[0]?.message)
          throw new Error(response.errors[0].message);
        return commentUrl(
          response.data?.addPullRequestReviewThreadReply?.comment?.url ?? "",
        );
      }
      return commentUrl(
        await this.gh(cwd, [
          kind,
          "comment",
          number,
          "--repo",
          repo,
          "--body-file",
          path,
        ]),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  private async diff(cwd: string, repo: string, number: string, full: boolean) {
    const meta = JSON.parse(
      await this.gh(cwd, [
        "pr",
        "view",
        number,
        "--repo",
        repo,
        "--json",
        `files,additions,deletions${full ? ",baseRefOid,headRefOid" : ""}`,
      ]),
    ) as DiffRow;
    let patch = "",
      truncated = false;
    try {
      patch = full
        ? await this.fullDiff(cwd, meta.baseRefOid, meta.headRefOid)
        : await this.gh(cwd, ["pr", "diff", number, "--repo", repo], true);
    } catch (error) {
      if (
        (error as ExecError).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ||
        (error as Error).message.includes("maxBuffer")
      )
        truncated = true;
      else throw error;
    }
    if (Buffer.byteLength(patch) > MAX_DIFF_BYTES) {
      patch = "";
      truncated = true;
    }
    const files = (meta.files ?? []).map(({ path, additions, deletions }) => ({
      path,
      additions,
      deletions,
    }));
    return {
      files,
      patch,
      truncated,
      additions:
        meta.additions || files.reduce((sum, f) => sum + f.additions, 0),
      deletions:
        meta.deletions || files.reduce((sum, f) => sum + f.deletions, 0),
    };
  }

  private async fullDiff(
    cwd: string,
    base: unknown,
    head: unknown,
  ): Promise<string> {
    if (
      ![base, head].every(
        (oid) => typeof oid === "string" && /^[0-9a-f]{40,64}$/i.test(oid),
      )
    )
      throw new Error("Pull request is missing base or head commit");
    const git = (args: string[]) =>
      exec("git", args, {
        cwd,
        timeout: 30_000,
        maxBuffer: MAX_DIFF_BYTES,
        encoding: "utf8",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      }).then((r) => r.stdout);
    const exists = (args: string[]) =>
      git(args).then(
        () => true,
        () => false,
      );
    let remotePromise: Promise<string | undefined> | undefined;
    const fetchRemote = () =>
      (remotePromise ??= (async () => {
        const remotes = (await git(["remote"]))
          .trim()
          .split(/\r?\n/)
          .filter(Boolean);
        const resolved = await git([
          "config",
          "--get-regexp",
          "remote\\..*\\.gh-resolved",
        ]).catch(() => "");
        let remote = remotes.find((name) =>
          resolved
            .split(/\r?\n/)
            .some(
              (line) => line.split(/\s/)[0] === `remote.${name}.gh-resolved`,
            ),
        );
        if (!remote) {
          const url = await this.gh(cwd, ["repo", "view", "--json", "url"])
            .then((s) => text(JSON.parse(s).url))
            .catch(() => "");
          const normalize = (s: string) =>
            s
              .trim()
              .replace(/^git@github.com:/, "https://github.com/")
              .replace(/\.git$|\/$/g, "")
              .toLowerCase();
          if (url)
            for (const name of remotes) {
              if (
                normalize(await git(["remote", "get-url", name])) ===
                normalize(url)
              ) {
                remote = name;
                break;
              }
            }
        }
        remote ??= remotes.includes("origin") ? "origin" : remotes[0];
        return remote;
      })());
    for (const oid of [base as string, head as string]) {
      if (!(await exists(["cat-file", "-e", `${oid}^{commit}`]))) {
        const remote = await fetchRemote();
        if (remote)
          await git(["fetch", "--no-tags", "--depth", "1", remote, oid]).catch(
            () => "",
          );
      }
      if (!(await exists(["cat-file", "-e", `${oid}^{commit}`])))
        throw new Error(
          `Missing git commit ${oid}. Fetch the pull request refs and try again.`,
        );
    }
    if (!(await exists(["merge-base", base as string, head as string]))) {
      const remote = await fetchRemote();
      if (remote)
        for (const deepen of ["50", "200", "800"]) {
          await git(["fetch", "--no-tags", "--deepen", deepen, remote]).catch(
            () => "",
          );
          if (await exists(["merge-base", base as string, head as string]))
            break;
        }
    }
    if (!(await exists(["merge-base", base as string, head as string])))
      throw new Error(
        `Cannot find a merge base for ${base} and ${head}. Fetch more history and try again.`,
      );
    return git([
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "-U999999",
      `${base}...${head}`,
    ]);
  }

  private async checkDetails(cwd: string, repo: string, id: unknown) {
    const jobId = text(id);
    if (!/^[1-9]\d*$/.test(jobId))
      throw new Error("Invalid GitHub repository or job ID");
    const prefix = `repos/${repo}`;
    const api = (endpoint: string) =>
      this.gh(cwd, ["api", "--hostname", "github.com", endpoint]).then((s) =>
        JSON.parse(s),
      );
    const job = (await api(`${prefix}/actions/jobs/${jobId}`)) as JobRow;
    if (String(job.id) !== jobId)
      throw new Error("GitHub returned a different job");
    const details = {
      steps: (job.steps ?? []).map((step) => ({
        name: step.name,
        state: checkState(step.status, step.conclusion),
        startedAt: step.started_at ?? null,
        completedAt: step.completed_at ?? null,
      })),
      annotations: [] as {
        path: string;
        line: number;
        message: string;
        level: string;
      }[],
      notice: null as string | null,
    };
    const checkPrefix = `https://api.github.com/${prefix}/check-runs/`;
    const checkId = job.check_run_url?.startsWith(checkPrefix)
      ? job.check_run_url.slice(checkPrefix.length)
      : "";
    if (!checkId || !/^\d+$/.test(checkId))
      details.notice =
        "Error annotations are unavailable. View the full log on GitHub.";
    else
      try {
        const rows = (await api(
          `${prefix}/check-runs/${checkId}/annotations?per_page=100`,
        )) as AnnotationRow[];
        details.annotations = rows.map((row) => ({
          path: row.path ?? "",
          line: row.start_line ?? 0,
          message: row.message ?? "",
          level: row.annotation_level ?? "",
        }));
        if (rows.length === 100)
          details.notice =
            "Showing the first 100 annotations. View the full log on GitHub for more.";
      } catch {
        details.notice =
          "Could not load error annotations. View the full log on GitHub.";
      }
    return details;
  }
}
