/**
 * The one-time `<code_graph>` turn hint, shared by the desktop
 * (`codeGraph.ts`) and the Irgatos Host (`host/code-graph.ts`), which adds it
 * for remote sessions. Pure: no Tauri, no React.
 */
import type { HarnessId } from "../../sessions/model/session";

/** Providers that get the `graphify` MCP server (and so the hint). */
export const CODE_GRAPH_HARNESSES: readonly HarnessId[] = [
  "claude",
  "antigravity",
  "vibe",
];

export function codeGraphContext(summary: string) {
  return `<code_graph>\nThis project has a Graphify code graph, built offline from its syntax trees, and the \`graphify\` MCP server is attached to this session. Use its tools for structural questions (where a symbol is defined, who calls it, what a change affects, how two parts connect) before searching widely, then read the files it points to. Do not run the graphify CLI in this project: Irgatos keeps the graph current outside the repository.\n${summary.trim() ? `\nReport excerpt:\n${summary.trim()}\n` : ""}</code_graph>`;
}
