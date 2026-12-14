import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  HostCodeGraph,
  codeGraphRpc,
  codeGraphTurnHint,
  graphCounts,
  reportExcerpt,
  type CodeGraphEvent,
} from "./code-graph";

// A stand-in Graphify: records its environment, writes the artifacts into
// GRAPHIFY_OUT, and with SLOW set waits so a test can cancel it.
const FAKE = `#!/bin/sh
env > "$GRAPHIFY_OUT/env.txt"
if [ -n "$SLOW" ] || [ -f "$GRAPHIFY_OUT/../slow" ]; then sleep 30; fi
if [ "$1" = "extract" ]; then
  printf '{"nodes":[{"id":"a","community":0},{"id":"b","community":1}],"links":[{"source":"a","target":"b"}]}' > "$GRAPHIFY_OUT/graph.json"
else
  printf '# Report\\n## Summary\\nTwo nodes.\\n## Other\\nskip\\n' > "$GRAPHIFY_OUT/GRAPH_REPORT.md"
  printf '<html>graph</html>' > "$GRAPHIFY_OUT/graph.html"
fi
`;

let home: string;
let bin: string;
let project: string;

const until = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new Error("timed out");
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "irgat-code-graph-"));
  bin = join(home, "bin");
  project = join(home, "project");
  await mkdir(bin, { recursive: true });
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(join(bin, "graphify"), FAKE);
  await writeFile(join(bin, "graphify-mcp"), "#!/bin/sh\n");
  await chmod(join(bin, "graphify"), 0o755);
  await chmod(join(bin, "graphify-mcp"), 0o755);
  process.env.SECRET_API_KEY = "must-not-leak";
});

afterEach(async () => {
  delete process.env.SECRET_API_KEY;
  await rm(home, { recursive: true, force: true });
});

const graph = () => new HostCodeGraph({ home, searchPath: [bin] });

describe("HostCodeGraph", () => {
  it("builds offline into the store with a cleared environment", async () => {
    const codeGraph = graph();
    const events: CodeGraphEvent[] = [];
    codeGraph.subscribe((event) => events.push(event));
    expect((await codeGraph.env()).installed).toBe(true);
    expect(await codeGraph.build(project, false)).toEqual({ started: true });
    const [building] = await codeGraph.status([project]);
    expect(building.state).toBe("building");
    await until(async () => (await codeGraph.status([project]))[0].state === "ready");
    const [ready] = await codeGraph.status([project]);
    expect(ready).toMatchObject({ nodes: 2, edges: 1, communities: 2, hasHtml: true, hasReport: true });
    expect(ready.graphId).toMatch(/^[0-9a-f]{64}$/);
    // Nothing is written inside the project.
    expect(await readdir(project)).toEqual(["src"]);
    const out = join(home, ".irgatos", "code-graph", ready.graphId!);
    const env = await readFile(join(out, "env.txt"), "utf8");
    expect(env).not.toContain("SECRET_API_KEY");
    expect(env).toContain(`GRAPHIFY_OUT=${out}`);
    expect(events.map((e) => e.state)).toContain("done");
  });

  it("serves MCP, summary and html only for a built graph", async () => {
    const codeGraph = graph();
    expect(await codeGraph.mcpSpec(join(project, "src"))).toBeNull();
    await codeGraph.build(project, true);
    await until(async () => (await codeGraph.status([project]))[0].state === "ready");
    const spec = await codeGraph.mcpSpec(join(project, "src"));
    expect(spec).toMatchObject({ name: "graphify", command: join(bin, "graphify-mcp") });
    expect(spec!.args[0]).toMatch(/graph\.json$/);
    expect(await codeGraph.summary(project)).toBe("## Summary\nTwo nodes.");
    const [{ graphId }] = await codeGraph.status([project]);
    const html = await codeGraph.readHtml(graphId);
    expect(Buffer.from(html.data, "base64").toString()).toBe("<html>graph</html>");
    expect(html.done).toBe(true);
    await expect(codeGraph.readHtml("../etc")).rejects.toThrow("Invalid graph");
    await codeGraph.saveSettings({ enabled: false });
    expect(await codeGraph.mcpSpec(project)).toBeNull();
    await expect(codeGraph.build(project, false)).rejects.toThrow("turned off");
  });

  it("cancels quietly, keeping the last good meta, and removes safely", async () => {
    const codeGraph = graph();
    await codeGraph.build(project, false);
    await until(async () => (await codeGraph.status([project]))[0].state === "ready");
    const [first] = await codeGraph.status([project]);
    const out = join(home, ".irgatos", "code-graph", first.graphId!);
    const meta = await readFile(join(out, "meta.json"), "utf8");
    await writeFile(join(out, "..", "slow"), "");
    await codeGraph.build(project, true);
    await until(async () =>
      readFile(join(out, "env.txt"), "utf8").then((t) => t.length > 0, () => false),
    );
    await codeGraph.cancel(project);
    await until(async () => (await codeGraph.status([project]))[0].state !== "building");
    expect(await readFile(join(out, "meta.json"), "utf8")).toBe(meta);
    await codeGraph.build(project, false);
    await codeGraph.remove(project);
    expect((await codeGraph.status([project]))[0].state).toBe("none");
    await expect(readdir(out)).rejects.toThrow();
  });

  it("reads the desktop's own store and switch for its local engine", async () => {
    const built = graph();
    await built.build(project, false);
    await until(async () => (await built.status([project]))[0].state === "ready");
    // The desktop keeps code-graph/ and code-graph.json in its app data.
    const local = new HostCodeGraph({ home, dataDir: join(home, ".irgatos"), searchPath: [bin] });
    expect(await local.mcpSpec(project)).not.toBeNull();
    await writeFile(join(home, ".irgatos", "code-graph.json"), '{"enabled":false,"autoRefreshMinutes":30}');
    expect(await local.mcpSpec(project)).toBeNull();
    const elsewhere = new HostCodeGraph({ home, dataDir: join(home, "app"), searchPath: [bin] });
    expect(await elsewhere.mcpSpec(project)).toBeNull();
  });

  it("reports a missing Graphify and refuses a build", async () => {
    await rm(join(bin, "graphify"));
    const codeGraph = new HostCodeGraph({ home, searchPath: [bin], platform: "win32" });
    await expect(codeGraph.build(project, false)).rejects.toThrow("not installed");
    await expect(codeGraph.install()).rejects.toThrow("uv is not installed");
  });

  it("installs with uv and records failures", async () => {
    await writeFile(join(bin, "uv"), '#!/bin/sh\necho "$@" > "$HOME/uv-args"\nexit 3\n');
    await chmod(join(bin, "uv"), 0o755);
    const codeGraph = graph();
    expect(await codeGraph.install()).toEqual({ started: true });
    expect(await codeGraph.install()).toEqual({ started: false });
    await until(async () => !(await codeGraph.env()).installing);
    expect(await readFile(join(home, "uv-args"), "utf8")).toContain("tool install --upgrade graphifyy[mcp]");
    expect((await codeGraph.env()).installError).toMatch(/exited with 3/);
  });

  it("dispatches RPC methods and rejects unknown ones", async () => {
    const codeGraph = graph();
    expect(await codeGraphRpc(codeGraph, "codeGraph.settings", {})).toEqual({ enabled: true });
    await expect(codeGraphRpc(codeGraph, "codeGraph.nope", {})).rejects.toThrow("Unsupported host method");
    await expect(codeGraphRpc(codeGraph, "codeGraph.status", { roots: "x" })).rejects.toThrow();
  });
});

describe("code graph helpers", () => {
  it("counts nodes, edges and communities", () => {
    expect(graphCounts('{"nodes":[{"community":1},{"community":1},{}],"edges":[1]}')).toEqual({
      nodes: 3,
      edges: 1,
      communities: 1,
    });
  });

  it("keeps only the summary sections and caps them", () => {
    expect(reportExcerpt("## Summary\nok\n## Files\nno\n## God Nodes\nyes")).toBe(
      "## Summary\nok\n## God Nodes\nyes",
    );
    expect([...reportExcerpt(`## Summary\n${"x".repeat(5000)}`)].length).toBe(1500);
  });

  it("hints once, only for attached providers with a graph", async () => {
    let attached: boolean | undefined;
    const hint = codeGraphTurnHint({ summary: async () => "## Summary" }, () => attached);
    expect(await hint("s1", "/p", "codex")).toBeNull();
    attached = false;
    expect(await hint("s1", "/p", "claude")).toBeNull();
    attached = undefined;
    expect(await hint("s1", "/p", "claude")).toContain("<code_graph>");
    expect(await hint("s1", "/p", "claude")).toBeNull();
    const none = codeGraphTurnHint({ summary: async () => null }, () => true);
    expect(await none("s2", "/p", "vibe")).toBeNull();
  });
});
