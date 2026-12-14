import { codeGraphMcpSpec, sharedMcpSpecs } from "./child";

/** One MCP server the user shares with every agent (Settings > MCP). Agents
 * start it as a local stdio command, the Irgatos bridge, which reaches the
 * real server through the app; the server's key never leaves the app. */
export type SharedMcpLaunch = {
  name: string;
  command: string;
  args: string[];
  env: [string, string][];
};

async function settle<T>(load: () => Promise<T>): Promise<T | undefined> {
  try {
    return await load();
  } catch {
    return undefined;
  }
}

/** Per session: whether its live process was started with the project's
 * `graphify` server. MCP servers are fixed at process start, so a graph
 * built later only reaches the session after its next launch. */
const codeGraphLaunched = new Map<string, boolean>();

/** True or false once the session has launched, undefined before. */
export function codeGraphAttached(sessionId: string): boolean | undefined {
  return codeGraphLaunched.get(sessionId);
}

export function forgetCodeGraphLaunch(sessionId: string): void {
  codeGraphLaunched.delete(sessionId);
}

/** The shared servers for a new agent session, plus the project's
 * `graphify` code graph when `cwd` has one. A remote host has no bridge
 * and gets none; the desktop's local engine gets the desktop's. A failure
 * here never stops a session from starting. */
export async function sharedMcpLaunches(
  cwd?: string,
  sessionId?: string,
): Promise<SharedMcpLaunch[]> {
  const [shared, graph] = await Promise.all([
    settle(() => sharedMcpSpecs<SharedMcpLaunch[]>()),
    cwd ? settle(() => codeGraphMcpSpec<SharedMcpLaunch | null>(cwd)) : null,
  ]);
  const launches = Array.isArray(shared) ? shared : [];
  // A server the user shares under the same name wins.
  const withGraph =
    !!graph?.name && !launches.some((launch) => launch.name === graph.name);
  if (sessionId) codeGraphLaunched.set(sessionId, withGraph);
  return withGraph && graph ? [...launches, graph] : launches;
}

/** ACP `session/new` and `session/load` stdio entries. */
export async function acpSharedMcpServers(
  cwd?: string,
  sessionId?: string,
): Promise<
  {
    name: string;
    command: string;
    args: string[];
    env: { name: string; value: string }[];
  }[]
> {
  return (await sharedMcpLaunches(cwd, sessionId)).map((launch) => ({
    name: launch.name,
    command: launch.command,
    args: launch.args,
    env: launch.env.map(([name, value]) => ({ name, value })),
  }));
}

/** Claude Code `--mcp-config` JSON, or undefined when nothing is shared. */
export function claudeSharedMcpConfig(
  launches: SharedMcpLaunch[],
): string | undefined {
  if (launches.length === 0) return undefined;
  return JSON.stringify({
    mcpServers: Object.fromEntries(
      launches.map((launch) => [
        launch.name,
        {
          type: "stdio",
          command: launch.command,
          args: launch.args,
          env: Object.fromEntries(launch.env),
        },
      ]),
    ),
  });
}

/** Codex thread config with the shared servers added. Each one is its own
 * `mcp_servers.<name>` override so the user's servers stay; when the config
 * already carries the whole table (a private Irgat store), they join it. */
export function withCodexSharedMcp(
  config: Record<string, unknown> | undefined,
  launches: SharedMcpLaunch[],
): Record<string, unknown> | undefined {
  if (launches.length === 0) return config;
  const servers = launches.map(
    (launch) =>
      [
        launch.name,
        {
          command: launch.command,
          args: launch.args,
          env: Object.fromEntries(launch.env),
        },
      ] as const,
  );
  const table = config?.mcp_servers;
  if (table !== null && typeof table === "object" && !Array.isArray(table)) {
    return {
      ...config,
      mcp_servers: { ...table, ...Object.fromEntries(servers) },
    };
  }
  return {
    ...config,
    ...Object.fromEntries(
      servers.map(([name, server]) => [`mcp_servers.${name}`, server]),
    ),
  };
}
