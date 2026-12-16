import { useEffect, useState, type ReactNode } from "react";
import type { WebProjects } from "../../model/protocol";
import type { WebProjectBrowse } from "../../model/webAccessProjects";
import { read, usePoll, write } from "../client";
import { startNewChatIn } from "./NewChat";
import {
  Archive,
  ArrowUp,
  Folder,
  FolderPlus,
  Globe,
} from "../../../../shared/ui/icons";
import {
  Empty,
  Group,
  plainButton,
  primaryButton,
  secondaryButton,
  SectionTitle,
  Spinner,
  useAction,
} from "./parts";

/** Projects as a page of the classic look, with its top bar. */
export function ProjectsScreen({ header, wide }: { header: ReactNode; wide: boolean }) {
  return (
    <div
      className={`mx-auto flex w-full flex-col gap-5 ${wide ? "max-w-[820px] pb-12 pt-[calc(var(--safe-top)+22px)]" : "pb-8 pt-[calc(var(--safe-top)+10px)]"}`}
    >
      <header className="flex flex-col gap-4 px-4">
        <div className="flex h-10 items-center justify-between gap-3">{header}</div>
        <h1 className="text-[32px] font-semibold leading-tight tracking-[-0.025em] text-(--ink)">
          Projects
        </h1>
      </header>
      <ProjectsSheet />
    </div>
  );
}

/** The Mac's projects: tap one for a new chat there, add a folder from the Mac or a connected machine, or archive one. */
export function ProjectsSheet() {
  const projects = usePoll(
    "projects",
    () => read<WebProjects>("projects"),
    () => 30_000,
  );
  const [adding, setAdding] = useState(false);
  const { busy, run } = useAction();
  const list = projects.data?.projects.filter((project) => project.path) ?? [];

  if (adding)
    return (
      <AddProject
        onDone={() => {
          setAdding(false);
          projects.reload();
        }}
      />
    );

  return (
    <div className="flex flex-col gap-4 px-5 pb-6">
      <button className={`${primaryButton} self-start`} onClick={() => setAdding(true)}>
        <FolderPlus className="size-4" />
        Add project
      </button>
      {!projects.data ? (
        projects.error ? (
          <Empty title="Can't load projects">{projects.error.message}</Empty>
        ) : (
          <Spinner />
        )
      ) : list.length ? (
        <Group>
          {list.map((project) => (
            <div key={project.path} className="flex items-center gap-1 pr-2">
              <button
                aria-label={`New chat in ${project.label}`}
                onClick={() => startNewChatIn(project.path)}
                className="web-press flex min-w-0 flex-1 items-center gap-3 py-3 pl-4 text-left active:bg-content/6"
              >
                {project.machine ? (
                  <Globe className="size-4 shrink-0 text-(--ink-3)" />
                ) : (
                  <Folder className="size-4 shrink-0 text-(--ink-3)" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[15px] font-semibold text-(--ink)">
                    {project.label}
                  </div>
                  <div className="truncate text-[12px] text-(--ink-3)">
                    {project.machine ?? "This Mac"} ·{" "}
                    <span className="font-mono">
                      {project.path.replace(/^remote:\/\/[^/]+/, "")}
                    </span>
                  </div>
                </div>
              </button>
              <button
                aria-label={`Archive ${project.label}`}
                className={plainButton}
                disabled={busy !== null}
                onClick={() => {
                  if (!confirm(`Archive ${project.label}? It leaves the list; its files and chats stay.`))
                    return;
                  void run(
                    project.path,
                    () => write("projectRemove", { path: project.path }),
                    "Archived",
                  ).then(projects.reload);
                }}
              >
                {busy === project.path ? <Spinner /> : <Archive className="size-4" />}
              </button>
            </div>
          ))}
        </Group>
      ) : (
        <Empty title="No projects yet">Add a folder from your Mac or a connected machine.</Empty>
      )}
    </div>
  );
}

/** Browses folders on the Mac (`machine` empty) or a connected machine and adds one. */
export function AddProject({ onDone }: { onDone: () => void }) {
  const [machine, setMachine] = useState("");
  const [path, setPath] = useState("");
  const [browse, setBrowse] = useState<WebProjectBrowse | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const { busy, run } = useAction();

  const go = (nextMachine: string, nextPath: string) => {
    setLoading(true);
    setError("");
    read<WebProjectBrowse>("projectBrowse", { machine: nextMachine, path: nextPath })
      .then((value) => {
        setBrowse(value);
        setPath(value.path);
      })
      .catch((reason: unknown) =>
        setError(reason instanceof Error ? reason.message : String(reason)),
      )
      .finally(() => setLoading(false));
  };
  // Starts at the Mac's home folder.
  useEffect(() => go("", ""), []);

  const pick = (id: string) => {
    setMachine(id);
    setBrowse((current) => (current ? { ...current, entries: [] } : current));
    go(id, "");
  };

  return (
    <div className="flex flex-col gap-4 px-5 pb-6">
      <div data-scroll-x className="-mx-1 flex gap-1.5 overflow-x-auto px-1 [scrollbar-width:none]">
        {[{ id: "", name: "This Mac" }, ...(browse?.machines ?? [])].map((entry) => (
          <button
            key={entry.id}
            onClick={() => pick(entry.id)}
            aria-pressed={machine === entry.id}
            className={`web-press flex h-8 shrink-0 items-center whitespace-nowrap rounded-full px-3 text-[14px] font-medium ${
              machine === entry.id
                ? "bg-(--ink) text-(--color-background-base)"
                : "bg-content/6 text-(--ink-2)"
            }`}
          >
            {entry.name}
          </button>
        ))}
      </div>
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          go(machine, path);
        }}
      >
        <input
          value={path}
          onChange={(event) => setPath(event.target.value)}
          aria-label="Folder path"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          className="glass min-w-0 flex-1 rounded-[14px] px-3.5 py-2.5 font-mono text-[14px] text-(--ink) outline-none"
        />
        <button className={secondaryButton} disabled={loading}>
          Go
        </button>
      </form>
      {error ? <div className="text-[14px] text-rose-400">{error}</div> : null}
      <SectionTitle>Folders</SectionTitle>
      <Group className="max-h-[42vh] overflow-y-auto">
        {browse?.parent ? (
          <button
            onClick={() => go(machine, browse.parent ?? "")}
            className="web-press flex w-full items-center gap-3 px-4 py-3 text-left text-[15px] text-(--ink-2)"
          >
            <ArrowUp className="size-4" />
            Up
          </button>
        ) : null}
        {loading ? (
          <div className="px-4 py-3">
            <Spinner />
          </div>
        ) : (
          browse?.entries.map((entry) => (
            <button
              key={entry.path}
              onClick={() => go(machine, entry.path)}
              className="web-press flex w-full items-center gap-3 px-4 py-3 text-left text-[15px] font-medium text-(--ink)"
            >
              <Folder className="size-4 shrink-0 text-(--ink-3)" />
              <span className="truncate">{entry.name}</span>
            </button>
          ))
        )}
      </Group>
      <div className="flex gap-2">
        <button className={secondaryButton} onClick={onDone}>
          Cancel
        </button>
        <button
          className={`${primaryButton} flex-1`}
          disabled={!browse || loading || busy !== null}
          onClick={() =>
            void run("add", () => write("projectAdd", { machine, path: browse?.path ?? "" }), "Project added").then(
              (added) => {
                if (added) onDone();
              },
            )
          }
        >
          {busy ? <Spinner /> : <FolderPlus className="size-4" />}
          Add {browse ? browse.path.split("/").filter(Boolean).pop() ?? "/" : "folder"}
        </button>
      </div>
    </div>
  );
}
