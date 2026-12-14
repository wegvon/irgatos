import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  configureChildBackend,
  acquireHarnessBridge,
} from "../src/integrations/harness/core/child";
import {
  HOST_ONLY_ENV,
  HostChildBackend,
  hostChildOptionsFromEnv,
} from "./child-backend";
import { HostStore } from "./store";
import { acquireHostOwner } from "./owner";
import { HostEngine } from "./engine";
import { hostProviders } from "./providers";
import { createHostServer, detectHostProviders } from "./server";
import { connectionInfo, installService, uninstallService } from "./service";
import { version } from "../package.json";
import { protectWindowsDirectory } from "./windows";
import { HostCodeGraph, codeGraphTurnHint } from "./code-graph";

process.umask(0o077);
// npm-based providers can launch Node subprocesses without a separate Node
// installation. Keep the packaged runtime first in the host's own PATH.
process.env.PATH = [dirname(process.execPath), process.env.PATH ?? ""].join(
  delimiter,
);
const args = process.argv.slice(2);
const command = args[0] ?? "help";
const option = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return fallback;
  if (!args[i + 1] || args[i + 1].startsWith("--"))
    throw new Error(`Missing --${name} value`);
  return args[i + 1];
};
const directory = resolve(
  option("data-dir", join(homedir(), ".irgat-host")),
);
const port = Number(option("port", "3774"));
/** Desktop local engine: the token arrives as stdin's first line, the chosen
 * port is announced on stdout, and stdin closing stops the host. */
const localEngine = args.includes("--local-token-stdin");
const READY_PREFIX = "IRGAT_HOST_READY ";
const readLocalToken = () =>
  new Promise<string>((resolve, reject) => {
    let buffer = "";
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const end = buffer.indexOf("\n");
      if (end < 0) {
        if (buffer.length > 256) fail(new Error("Invalid local token"));
        return;
      }
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.pause();
      const token = buffer.slice(0, end).trim();
      if (!/^[A-Za-z0-9_-]{43}$/.test(token))
        return reject(new Error("Invalid local token"));
      resolve(token);
    };
    const onEnd = () => fail(new Error("Missing local token"));
    const fail = (error: Error) => {
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      reject(error);
    };
    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
  });
const statePath = join(directory, "running.json");
type Running = { pid: number; port: number; secret: string };
/**
 * A concurrent `status` can catch the file mid-write, and a hand-edited file
 * can hold anything. Both must read as "no host running" rather than crash the
 * CLI or produce a request to `127.0.0.1:undefined`.
 */
const readRunning = (): Running | undefined => {
  if (!existsSync(statePath)) return;
  try {
    const parsed: unknown = JSON.parse(readFileSync(statePath, "utf8"));
    if (!parsed || typeof parsed !== "object") return;
    const { pid, port: statePort, secret } = parsed as Partial<Running>;
    if (
      typeof pid !== "number" ||
      typeof statePort !== "number" ||
      typeof secret !== "string" ||
      !secret
    )
      return;
    return { pid, port: statePort, secret };
  } catch {
    return;
  }
};
/** Readers must never see a truncated file, so publish it with one rename. */
const writeRunning = (state: Running) => {
  const temporary = `${statePath}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
    renameSync(temporary, statePath);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
};
const lifecycle = async (state: Running, action: "status" | "stop") => {
  const response = await fetch(`http://127.0.0.1:${state.port}/lifecycle`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${state.secret}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action }),
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error("Could not verify the running host");
};

async function main() {
  if (command === "--version") {
    console.log(version);
    return;
  }
  if (command === "help" || command === "--help") {
    console.log(`Irgatos Host (experimental; Node 24+; Windows/Linux/macOS)
  serve                 Run in foreground on 127.0.0.1
  start                 Run detached from this terminal
  service install       Install/start the persistent user service
  service uninstall     Stop the host and remove its service; keeps data
  connection-info       Print the running host's port (JSON)
  status                Check the running host
  stop                  Stop the host and interrupt its running turns
  pair --name <device>  Issue a device credential (shown once)
  devices               List paired devices
  revoke <device-id>    Revoke a device credential
Options: --data-dir <directory> --port <port> (default 3774; serve accepts 0)
         --local-token-stdin  serve: desktop local engine mode (token on stdin)
Connect another computer using an SSH forward to the loopback port.`);
    return;
  }
  if (
    !Number.isInteger(port) ||
    port < (command === "serve" ? 0 : 1) ||
    port > 65535
  )
    throw new Error("Invalid port");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") await protectWindowsDirectory(directory);
  else chmodSync(directory, 0o700);
  if (command === "connection-info") {
    console.log(JSON.stringify(await connectionInfo(directory)));
    return;
  }
  if (command === "service" && args[1] === "uninstall") {
    const notes = await uninstallService();
    // Also stops a manually started host, or one the service manager left.
    const state = readRunning();
    if (state) {
      await lifecycle(state, "stop").catch(() => undefined);
      for (let i = 0; i < 200 && existsSync(statePath); i++)
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    console.log(
      [
        existsSync(statePath)
          ? "The host service was removed, but the host is still running. Run stop, or end its process."
          : "The host is stopped and will not start automatically.",
        `Sessions, logs and device credentials are kept in ${directory}. Delete that directory only if you want to erase them.`,
        ...notes,
      ].join("\n"),
    );
    return;
  }
  if (command === "service") {
    if (args[1] !== "install")
      throw new Error("Use: service install, or service uninstall");
    console.log(
      JSON.stringify(
        await installService({
          directory,
          port,
          executable: process.execPath,
          entry: fileURLToPath(import.meta.url),
        }),
      ),
    );
    return;
  }
  if (command === "status" || command === "stop") {
    const state = readRunning();
    if (!state) {
      console.log("Host is stopped");
      return;
    }
    await lifecycle(state, command);
    console.log(
      command === "stop"
        ? "Host is stopping"
        : `Host is running (PID ${state.pid}, port ${state.port})`,
    );
    return;
  }
  if (command === "start") {
    const log = openSync(join(directory, "host.log"), "a", 0o600);
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(import.meta.url),
        "serve",
        "--data-dir",
        directory,
        "--port",
        String(port),
      ],
      {
        detached: true,
        windowsHide: true,
        stdio: ["ignore", log, log],
        env: process.env,
      },
    );
    child.unref();
    closeSync(log);
    for (let i = 0; i < (process.platform === "win32" ? 150 : 50); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const state = readRunning();
      if (state && state.pid === child.pid) {
        console.log(
          `Host started on 127.0.0.1:${state.port}. It will continue after this terminal closes.`,
        );
        return;
      }
    }
    throw new Error(`Host did not start. See ${join(directory, "host.log")}`);
  }
  const store = new HostStore(join(directory, "host.db"));
  if (command === "pair") {
    const device = store.issueDevice(option("name", "Desktop"));
    console.log(
      JSON.stringify(
        { ...device, environmentId: store.environmentId },
        null,
        args.includes("--json") ? undefined : 2,
      ),
    );
    store.close();
    return;
  }
  if (command === "devices") {
    console.log(
      JSON.stringify(
        store.db.prepare("SELECT id, name FROM devices").all(),
        null,
        2,
      ),
    );
    store.close();
    return;
  }
  if (command === "revoke") {
    if (!args[1] || args[1].startsWith("--"))
      throw new Error("Provide a device ID to revoke");
    const revoked = store.revokeDevice(args[1]);
    store.close();
    if (!revoked) throw new Error("Device not found");
    console.log("Device revoked");
    return;
  }
  if (command !== "serve") {
    store.close();
    throw new Error("Unknown command; run with --help");
  }
  const localToken = localEngine ? await readLocalToken() : undefined;
  const releaseOwner = await acquireHostOwner(directory);
  // The desktop's local engine reads the desktop's own graphs, and the
  // desktop builds them, serves them and adds the turn hint itself.
  const localGraphDir = process.env.IRGAT_HOST_CODE_GRAPH_DIR;
  const codeGraph = localEngine ? undefined : new HostCodeGraph();
  const childOptions = {
    ...hostChildOptionsFromEnv(),
    codeGraph: localEngine
      ? localGraphDir
        ? new HostCodeGraph({ dataDir: localGraphDir })
        : undefined
      : codeGraph,
  };
  // Grants reach provider children only through the backend, never through
  // the environment of Git, workspace commands or other host processes.
  for (const key of HOST_ONLY_ENV) delete process.env[key];
  const backend = new HostChildBackend({}, childOptions);
  const cleanup = () => {
    rmSync(statePath, { force: true });
    store.close();
    releaseOwner();
  };
  try {
    configureChildBackend(backend);
    const release = await acquireHarnessBridge();
    const detect = () =>
      detectHostProviders((provider) => backend.resolve(provider));
    const available = await detect();
    const engine = new HostEngine(store, hostProviders);
    if (codeGraph) engine.turnHint = codeGraphTurnHint(codeGraph);
    if (localToken) store.allowSessionToken(localToken);
    const secret = randomBytes(32).toString("base64url");
    let stopping = false;
    let stop: () => Promise<void>;
    // A separate local administrative credential cannot be used as a paired
    // client credential, and is never sent to the desktop.
    const server = createHostServer(engine, available, (request, response) => {
      if (
        request.method !== "POST" ||
        request.headers.origin ||
        request.headers.authorization !== `Bearer ${secret}`
      ) {
        response.writeHead(403).end();
        return;
      }
      let body = "";
      request.on("data", (chunk) => {
        body += String(chunk);
        if (body.length > 128) request.destroy();
      });
      request.on("end", () => {
        try {
          const action = JSON.parse(body).action;
          if (action !== "status" && action !== "stop") {
            response.writeHead(400).end();
            return;
          }
          // Stop only once the reply is flushed: closing connections first
          // would reset the socket before the caller reads its answer.
          response.end("{}", () => {
            if (action === "stop") void stop();
          });
        } catch {
          response.writeHead(400).end();
        }
      });
    }, detect, { codeGraph });
    stop = async () => {
      if (stopping) return;
      stopping = true;
      server.close();
      server.closeAllConnections();
      try {
        codeGraph?.close();
        await engine.close();
        await backend.close();
      } finally {
        // A failing close must not leave running.json and the owner lock behind.
        release();
        cleanup();
      }
    };
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    const address = server.address();
    const bound =
      address && typeof address === "object" ? address.port : port;
    writeRunning({ pid: process.pid, port: bound, secret });
    if (localEngine) {
      // The desktop owns this host: when it goes away, so does the host.
      process.stdin.once("end", () => void stop());
      process.stdin.once("close", () => void stop());
      process.stdin.resume();
      console.log(
        `${READY_PREFIX}${JSON.stringify({
          port: bound,
          environmentId: store.environmentId,
          pid: process.pid,
        })}`,
      );
    }
    process.once("SIGTERM", () => {
      void stop();
    });
    process.once("SIGINT", () => {
      void stop();
    });
    console.log(
      `Irgatos Host ${store.environmentId} listening on 127.0.0.1:${bound}`,
    );
    console.log(
      `Providers: ${available.join(", ") || "none found; install and authenticate a supported provider on this host"}`,
    );
  } catch (error) {
    try {
      await backend.close();
    } finally {
      cleanup();
    }
    throw error;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
