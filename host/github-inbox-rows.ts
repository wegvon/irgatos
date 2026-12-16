import type {
  GithubWorkItem,
  GithubWorkItemComment,
  GithubWorkItemThread,
} from "../src/features/inbox/model/githubTasks";
import type { GithubPrCheckState } from "../src/features/inbox/model/githubPrChecks";

/** Input checks and gh JSON row mapping for the Host's GitHub Inbox commands. */
export const avatar = (login = "") =>
  login.trim()
    ? `https://avatars.githubusercontent.com/${encodeURIComponent(login.trim())}?s=64`
    : "";
export const text = (value: unknown) =>
  typeof value === "string" ? value.trim() : "";
export function repoSlug(value: unknown): string {
  const repo = text(value);
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ||
    repo.split("/").some((p) => p === "." || p === "..")
  )
    throw new Error("Invalid GitHub repository");
  return repo;
}
export function itemKind(value: unknown): "issue" | "pr" {
  if (value !== "issue" && value !== "pr")
    throw new Error("Unknown GitHub task kind");
  return value;
}
export function itemNumber(value: unknown): string {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new Error("Invalid GitHub item number");
  return String(value);
}
export const itemFields = (kind: string) =>
  "number,title,url,state,createdAt,updatedAt,labels,assignees," +
  (kind === "pr" ? "isDraft" : "stateReason");
export type ItemRow = Omit<GithubWorkItem, "repo" | "draft" | "kind"> & {
  isDraft?: boolean;
};
export function workItem(
  row: ItemRow,
  repo: string,
  kind: "issue" | "pr",
): GithubWorkItem {
  return {
    kind,
    repo,
    number: row.number,
    title: row.title,
    url: row.url,
    state: row.state.toLowerCase(),
    stateReason: row.stateReason?.toLowerCase() ?? "",
    createdAt: row.createdAt ?? "",
    updatedAt: row.updatedAt ?? "",
    draft: row.isDraft ?? false,
    labels: (row.labels ?? []).map((label) => ({
      name: label.name,
      color: label.color ?? "",
    })),
    assignees: (row.assignees ?? []).map(({ login }) => ({
      login,
      avatarUrl: avatar(login),
    })),
  };
}

export function commentUrl(output: string): string {
  const url = output
    .split(/\r?\n/)
    .reverse()
    .map((s) => s.trim())
    .find((s) => /^https?:\/\//.test(s));
  if (!url)
    throw new Error(output.trim() || "GitHub did not return a comment URL");
  return url;
}
export type DiffRow = {
  files?: { path: string; additions: number; deletions: number }[];
  additions?: number;
  deletions?: number;
  baseRefOid?: string;
  headRefOid?: string;
};
export type CheckRow = {
  __typename?: string;
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string;
  state?: string;
  workflowName?: string;
  detailsUrl?: string;
  targetUrl?: string;
  createdAt?: string;
  startedAt?: string;
  completedAt?: string;
};
export type ChecksRow = { headRefOid: string; statusCheckRollup?: CheckRow[] };
export type JobRow = {
  id: number;
  check_run_url?: string;
  steps?: {
    name: string;
    status: string;
    conclusion?: string;
    started_at?: string;
    completed_at?: string;
  }[];
};
export type AnnotationRow = {
  path?: string;
  start_line?: number;
  message?: string;
  annotation_level?: string;
};
export function conclusionState(value = ""): GithubPrCheckState {
  switch (value.trim().toUpperCase()) {
    case "SUCCESS":
      return "pass";
    case "FAILURE":
    case "ERROR":
    case "TIMED_OUT":
    case "ACTION_REQUIRED":
    case "STARTUP_FAILURE":
      return "fail";
    case "QUEUED":
    case "IN_PROGRESS":
    case "PENDING":
    case "WAITING":
    case "REQUESTED":
      return "pending";
    case "NEUTRAL":
    case "SKIPPED":
      return "skipping";
    case "CANCELLED":
      return "cancel";
    default:
      return "unknown";
  }
}
export function checkState(status = "", conclusion = ""): GithubPrCheckState {
  const s = status.trim().toUpperCase();
  if (["QUEUED", "IN_PROGRESS", "PENDING", "WAITING", "REQUESTED"].includes(s))
    return "pending";
  return s === "COMPLETED" || !s ? conclusionState(conclusion) : "unknown";
}
export function checkFromRow(row: CheckRow) {
  const context = row.__typename
    ? row.__typename.toLowerCase() === "statuscontext"
    : !!row.context;
  return {
    name: (context ? row.context : row.name) ?? "",
    workflow: context ? "" : (row.workflowName ?? ""),
    state: context
      ? conclusionState(row.state)
      : checkState(row.status, row.conclusion),
    url: text(context ? row.targetUrl : row.detailsUrl) || null,
    startedAt: (context ? row.createdAt : row.startedAt) ?? null,
    completedAt: context ? null : (row.completedAt ?? null),
  };
}

export type CommentRow = {
  id?: string;
  author?: { login?: string };
  body?: string;
  createdAt?: string;
  url?: string;
  path?: string;
  line?: number;
  originalLine?: number;
  isMinimized?: boolean;
  state?: string;
  submittedAt?: string;
};
export type Nodes<T> = { nodes: T[]; totalCount: number };
export type ThreadRow = {
  comments?: Nodes<CommentRow>;
  reviews?: Nodes<CommentRow>;
  reviewThreads?: Nodes<{
    id: string;
    path: string;
    isResolved: boolean;
    comments: Nodes<CommentRow>;
  }>;
  commits?: Nodes<{
    commit: {
      oid: string;
      committedDate: string;
      messageHeadline: string;
      url: string;
      author?: { name?: string; user?: { login?: string } };
    };
  }>;
  reviewDecision?: string;
  baseRefName?: string;
  headRefName?: string;
};
export function mappedComment(
  row: CommentRow,
  kind: string,
  path = "",
  resolved = false,
): GithubWorkItemComment | null {
  if (row.isMinimized) return null;
  const author = text(row.author?.login),
    createdAt = text(row.createdAt);
  return {
    id: text(row.id) || `${kind}:${author}:${createdAt}`,
    kind,
    author,
    authorAvatarUrl: avatar(author),
    body: row.body ?? "",
    createdAt,
    url: row.url ?? "",
    state: "",
    path: text(row.path) || text(path),
    line: row.line ?? row.originalLine ?? null,
    resolved,
    threadId: "",
    replies: [],
  };
}
export function threadFromJson(json: string, kind: string): GithubWorkItemThread {
  const response = JSON.parse(json);
  const row = response.data?.repository?.[
    kind === "pr" ? "pullRequest" : "issue"
  ] as ThreadRow | undefined;
  if (!row)
    throw new Error(response.errors?.[0]?.message || "GitHub item not found");
  const comments: GithubWorkItemComment[] = [];
  for (const comment of row.comments?.nodes ?? []) {
    const mapped = mappedComment(comment, "comment");
    if (mapped) comments.push(mapped);
  }
  for (const review of row.reviews?.nodes ?? []) {
    const state = text(review.state).toUpperCase();
    if (
      !state ||
      state === "PENDING" ||
      (state === "COMMENTED" && !text(review.body)) ||
      !text(review.submittedAt)
    )
      continue;
    const mapped = mappedComment(
      { ...review, createdAt: review.submittedAt },
      "review",
    );
    if (mapped) comments.push({ ...mapped, state });
  }
  for (const thread of row.reviewThreads?.nodes ?? []) {
    const mapped = thread.comments.nodes
      .map((c) =>
        mappedComment(c, "review_comment", thread.path, thread.isResolved),
      )
      .filter((c): c is GithubWorkItemComment => c !== null)
      .map((c) => ({ ...c, threadId: thread.id }));
    if (mapped[0]) comments.push({ ...mapped[0], replies: mapped.slice(1) });
  }
  comments.sort(
    (a, b) =>
      a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
  const commits = (row.commits?.nodes ?? [])
    .map(({ commit }) => commit)
    .filter((c) => text(c.oid) && text(c.committedDate))
    .map((c) => ({
      oid: c.oid,
      messageHeadline: c.messageHeadline,
      committedDate: c.committedDate,
      url: c.url,
      author: text(c.author?.user?.login) || c.author?.name || "",
    }));
  const truncated = [
    row.comments,
    row.reviews,
    row.reviewThreads,
    row.commits,
  ].some((n) => n && n.nodes.length < n.totalCount);
  return {
    comments,
    commits,
    truncated,
    reviewDecision: row.reviewDecision ?? "",
    baseRefName: row.baseRefName ?? "",
    headRefName: row.headRefName ?? "",
  };
}

export const ISSUE_THREAD_QUERY = `query InboxIssueThread($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { issue(number: $number) {
    comments(last: 40) { totalCount nodes { id author { login } body createdAt url isMinimized } }
  } }
}`;
export const PR_THREAD_QUERY = `query InboxPullRequestThread($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewDecision baseRefName headRefName
    commits(last: 40) { totalCount nodes { commit { oid messageHeadline committedDate url author { name user { login } } } } }
    comments(last: 40) { totalCount nodes { id author { login } body createdAt url isMinimized } }
    reviews(last: 40) { totalCount nodes { id author { login } body state submittedAt url } }
    reviewThreads(last: 20) { totalCount nodes { id isResolved path comments(first: 8) { totalCount nodes { id author { login } body createdAt url path line originalLine isMinimized } } } }
  } }
}`;
export const REPLY_MUTATION = `mutation InboxReviewReply($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId body: $body }) { comment { url } }
}`;
