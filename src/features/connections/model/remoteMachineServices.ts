import { invoke } from "@tauri-apps/api/core";
import type { ServiceStatus } from "../../service-status/model/serviceStatus";
import { reportRemoteMachineStatus, remoteRequest } from "./connections";
import type { RemoteMachine } from "./protocol";

/** How long one machine may take to answer before it counts as offline. */
export const MACHINE_CHECK_TIMEOUT_MS = 4_000;

/**
 * Every configured remote machine as a service, checked in parallel with
 * `environment.describe`. A slow or unreachable machine is reported offline
 * after the timeout instead of holding the others up.
 */
export async function remoteMachineServices(
  timeoutMs = MACHINE_CHECK_TIMEOUT_MS,
): Promise<ServiceStatus[]> {
  const machines = await invoke<RemoteMachine[]>("remote_machines");
  return Promise.all(
    (Array.isArray(machines) ? machines : []).map((machine) =>
      checkMachine(machine, timeoutMs),
    ),
  );
}

async function checkMachine(
  machine: RemoteMachine,
  timeoutMs: number,
): Promise<ServiceStatus> {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const base = {
    id: `remote:${machine.id}`,
    host: machine.ssh?.target ?? machine.endpoint,
    label: machine.name,
  };
  try {
    await Promise.race([
      remoteRequest(machine.id, "environment.describe"),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`No answer in ${timeoutMs / 1000}s`)),
          timeoutMs,
        );
      }),
    ]);
    reportRemoteMachineStatus(machine.id, true);
    return { ...base, state: "online", latencyMs: Date.now() - started, detail: null };
  } catch (reason) {
    reportRemoteMachineStatus(machine.id, false);
    const detail = String(reason instanceof Error ? reason.message : reason)
      .replace(/^Error: /, "")
      .slice(0, 200);
    return { ...base, state: "offline", latencyMs: null, detail };
  } finally {
    clearTimeout(timer);
  }
}
