import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const connections = vi.hoisted(() => ({
  remoteRequest: vi.fn(),
  reportRemoteMachineStatus: vi.fn(),
}));
vi.mock("./connections", () => connections);

import { remoteMachineServices } from "./remoteMachineServices";

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(invoke).mockResolvedValue([
    { id: "m-1", name: "Build box", endpoint: "http://box:7777", environmentId: "e1" },
    { id: "m-2", name: "Old box", endpoint: "http://old", environmentId: "e2", ssh: { target: "me@old", remotePort: 1 } },
    { id: "m-3", name: "Slow box", endpoint: "http://slow", environmentId: "e3" },
  ]);
  connections.remoteRequest.mockImplementation((id: string) =>
    id === "m-1"
      ? Promise.resolve({})
      : id === "m-2"
        ? Promise.reject("Error: connection refused")
        : new Promise(() => {}),
  );
});

it("reports each machine online or offline, without waiting on a hung one", async () => {
  const services = await remoteMachineServices(20);
  expect(services).toEqual([
    expect.objectContaining({ id: "remote:m-1", label: "Build box", host: "http://box:7777", state: "online", detail: null }),
    expect.objectContaining({ id: "remote:m-2", label: "Old box", host: "me@old", state: "offline", latencyMs: null, detail: "connection refused" }),
    expect.objectContaining({ id: "remote:m-3", label: "Slow box", state: "offline", detail: "No answer in 0.02s" }),
  ]);
  expect(typeof services[0]!.latencyMs).toBe("number");
  expect(connections.reportRemoteMachineStatus).toHaveBeenCalledWith("m-2", false);
});
