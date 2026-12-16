import { useMemo, useState } from "react";
import type { FleetEntry } from "../../../fleet/model/fleet";
import type { WebOverview, WebProject, WebProjects } from "../../model/protocol";
import type { WebWorktree } from "../../model/webAccess";
import { read, usePoll, write } from "../client";
import { allEntries } from "../ui/Chats";
import { startNewChatIn } from "../ui/NewChat";
import { AddProject } from "../ui/Projects";
import { Harness, Spinner, useAction } from "../ui/parts";
import {
  Archive,
  ChevronDown,
  Folder,
  FolderPlus,
  GitBranch,
  Globe,
  Monitor,
  Plus,
  Search,
  Trash2,
} from "../../../../shared/ui/icons";
import { Card, PageHeader, Pill } from "./kit";
import { VigilChatRow } from "./VigilChats";

const THIS_MAC = "This Mac";

/** The path as its machine sees it: a remote project drops its `remote://id`. */
export const shownPath = (path: string) => path.replace(/^remote:\/\/[^/]+/, "");

/** Projects grouped by the machine they live on, this Mac first. */
export function byMachine(projects: WebProject[]) {
  const groups = new Map<string, WebProject[]>();
  for (const project of projects) {
    const machine = project.machine ?? THIS_MAC;
    groups.set(machine, [...(groups.get(machine) ?? []), project]);
  }
  return [...groups].sort(([a], [b]) =>
    a === THIS_MAC ? -1 : b === THIS_MAC ? 1 : a.localeCompare(b),
  );
}

/**
 * Projects as Vigil cards, one per machine: each row says what its chats are
 * doing and opens to them, a new chat there, its worktrees, or archiving it.
 */
export function VigilProjects({
  overview,
  now,
}: {
  overview: WebOverview | null;
  now: number;
}) {
  const projects = usePoll(
    "projects",
    () => read<WebProjects>("projects"),
    () => 30_000,
  );
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const list = useMemo(() => {
    const words = query.trim().toLowerCase();
    return (projects.data?.projects ?? []).filter(
      (project) =>
        project.path &&
        (!words ||
          `${project.label} ${project.path} ${project.machine ?? ""}`
            .toLowerCase()
            .includes(words)),
    );
  }, [projects.data, query]);
  const chats = useMemo(() => {
    const map = new Map<string, FleetEntry[]>();
    for (const entry of overview ? allEntries(overview) : [])
      map.set(entry.project, [...(map.get(entry.project) ?? []), entry]);
    return map;
  }, [overview]);
  const total = projects.data?.projects.filter((p) => p.path).length ?? 0;
  const groups = byMachine(list);
  const machines = new Set(
    projects.data?.projects.filter((p) => p.path).map((p) => p.machine ?? THIS_MAC),
  ).size;

  return (
    <div className="vg-page">
      <div className="vg-stack">
        <PageHeader
          title="Projects"
          sub={
            projects.data
              ? `${total} ${total === 1 ? "project" : "projects"}${machines > 1 ? ` on ${machines} machines` : ""}`
              : "Loading…"
          }
          actions={
            adding ? null : (
              <button className="ig-primary web-press" onClick={() => setAdding(true)}>
                <FolderPlus className="size-4" />
                Add project
              </button>
            )
          }
        />
        {adding ? (
          <Card title="Add a project" sub="Pick a folder on this Mac or a connected machine.">
            <div className="-mx-5 -mb-6">
              <AddProject
                onDone={() => {
                  setAdding(false);
                  projects.reload();
                }}
              />
            </div>
          </Card>
        ) : !projects.data ? (
          <div className="flex justify-center py-16 text-(--ig-faint)">
            {projects.error ? (
              <span className="ig-empty">{projects.error.message}</span>
            ) : (
              <Spinner className="size-5" />
            )}
          </div>
        ) : (
          <>
            {total > 5 ? (
              <label className="ig-search">
                <Search className="size-4 shrink-0" />
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Find a project"
                  aria-label="Find a project"
                />
              </label>
            ) : null}
            {groups.length ? (
              groups.map(([machine, items]) => (
                <Card
                  key={machine}
                  title={
                    <>
                      {machine === THIS_MAC ? (
                        <Monitor className="size-4 text-(--ig-muted)" />
                      ) : (
                        <Globe className="size-4 text-(--ig-muted)" />
                      )}
                      {machine}
                    </>
                  }
                  sub={`${items.length} ${items.length === 1 ? "project" : "projects"}`}
                >
                  <div className="flex flex-col">
                    {items.map((project) => (
                      <ProjectRow
                        key={project.path}
                        project={project}
                        chats={chats.get(project.path) ?? []}
                        now={now}
                        open={open === project.path}
                        onToggle={() =>
                          setOpen((current) =>
                            current === project.path ? null : project.path,
                          )
                        }
                        onArchived={projects.reload}
                      />
                    ))}
                  </div>
                </Card>
              ))
            ) : (
              <Card>
                <div className="ig-empty">
                  {total ? "No project matches." : "No projects yet. Add a folder to start."}
                </div>
              </Card>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function ProjectRow({
  project,
  chats,
  now,
  open,
  onToggle,
  onArchived,
}: {
  project: WebProject;
  chats: FleetEntry[];
  now: number;
  open: boolean;
  onToggle: () => void;
  onArchived: () => void;
}) {
  const waiting = chats.filter((entry) => entry.bucket === "needsYou").length;
  const running = chats.filter((entry) => entry.bucket === "running").length;
  const { busy, run } = useAction();
  return (
    <div className="ig-proj" data-open={open || undefined}>
      <button
        className="ig-list-row web-press"
        aria-expanded={open}
        onClick={onToggle}
      >
        <span className="ig-ico">
          <Folder className="size-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="ig-strong block truncate">{project.label}</span>
          <span className="ig-meta ig-mono block truncate">
            {shownPath(project.path)}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-1.5">
          {waiting ? <Pill tone="warn">{waiting} waiting</Pill> : null}
          {running ? <Pill tone="info">{running} running</Pill> : null}
          {!waiting && !running && chats.length ? (
            <Pill>{chats.length} open</Pill>
          ) : null}
          <ChevronDown
            className={`size-4 text-(--ig-faint) transition-transform ${open ? "rotate-180" : ""}`}
          />
        </span>
      </button>
      {open ? (
        <div className="ig-proj-body web-pop-in">
          <div className="flex flex-wrap items-center gap-2">
            <button
              className="ig-primary web-press"
              onClick={() => startNewChatIn(project.path)}
            >
              <Plus className="size-4" />
              New chat here
            </button>
            <span className="ig-meta flex min-w-0 items-center gap-1.5">
              <Harness harness={project.choice.harness} className="size-3.5" />
              <span className="truncate">
                {project.choice.title} · {project.choice.modelName}
              </span>
            </span>
            <button
              className="ig-btn web-press ml-auto"
              aria-label={`Archive ${project.label}`}
              disabled={busy !== null}
              onClick={() => {
                if (
                  !confirm(
                    `Archive ${project.label}? It leaves the list; its files and chats stay.`,
                  )
                )
                  return;
                void run(
                  "archive",
                  () => write("projectRemove", { path: project.path }),
                  "Archived",
                ).then(onArchived);
              }}
            >
              {busy === "archive" ? <Spinner className="size-4" /> : <Archive className="size-4" />}
              Archive
            </button>
          </div>
          {chats.length ? (
            <div>
              <p className="ig-section-label mb-1 mt-3">Open chats</p>
              {chats.map((entry) => (
                <VigilChatRow key={entry.sessionId} entry={entry} now={now} />
              ))}
            </div>
          ) : (
            <p className="ig-meta mt-3">No open chats here.</p>
          )}
          <Worktrees cwd={project.path} />
        </div>
      ) : null}
    </div>
  );
}

/** The project's linked worktrees, each removable; its branch stays. */
function Worktrees({ cwd }: { cwd: string }) {
  const worktrees = usePoll(
    `worktrees:${cwd}`,
    () => read<{ worktrees: WebWorktree[] }>("worktrees", { cwd }),
    () => 60_000,
  );
  const { busy, run } = useAction();
  const linked = worktrees.data?.worktrees.filter((tree) => !tree.isMain) ?? [];
  if (!linked.length) return null;
  return (
    <div>
      <p className="ig-section-label mb-1 mt-3">Worktrees</p>
      {linked.map((tree) => {
        const notes = [
          tree.dirty ? "uncommitted changes" : null,
          tree.unpushed ? `${tree.unpushed} unpushed` : null,
          tree.sessionIds?.length ? `${tree.sessionIds.length} ${tree.sessionIds.length === 1 ? "chat" : "chats"}` : null,
          tree.missing ? "folder missing" : null,
        ].filter(Boolean);
        return (
          <div key={tree.path} className="ig-list-row">
            <span className="ig-ico">
              <GitBranch className="size-4" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="ig-strong block truncate">
                {tree.branch ?? "Detached"}
              </span>
              <span className="ig-meta block truncate">
                {notes.length ? notes.join(" · ") : shownPath(tree.path)}
              </span>
            </span>
            <button
              className="ig-icon-btn web-press"
              aria-label={`Delete worktree ${tree.branch ?? tree.path}`}
              disabled={busy !== null || tree.locked}
              onClick={() => {
                if (
                  !confirm(
                    `Delete the worktree for ${tree.branch ?? tree.path}? Its branch stays.`,
                  )
                )
                  return;
                void run(
                  tree.path,
                  () => write("removeWorktree", { cwd, path: tree.path }),
                  "Worktree deleted",
                ).then(worktrees.reload);
              }}
            >
              {busy === tree.path ? <Spinner className="size-4" /> : <Trash2 className="size-4" />}
            </button>
          </div>
        );
      })}
    </div>
  );
}
