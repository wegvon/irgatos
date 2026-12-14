import { expect, it } from "vitest";
import { buildFleet, countNeedsYou } from "../../fleet/model/fleet";
import { newSession } from "../../sessions/model/session";
import { deployResultMessage, pendingDeploys, type DeployRequest } from "./deployRequest";

const request = (patch: Partial<DeployRequest> = {}): DeployRequest => ({
  id: "abc12345",
  target: "prod",
  branch: "main",
  commit: "0123456789abcdef",
  dirty: false,
  status: "pending_approval",
  requestedAt: 1,
  updatedAt: 1,
  ...patch,
});

it("tells the agent how its deploy ended", () => {
  const failed = deployResultMessage(
    request({ status: "failed", exitCode: 2, output: "Error: build broke", urls: [] }),
  );
  expect(failed).toContain("Production deploy abc12345 failed (exit 2).");
  expect(failed).toContain("Error: build broke");
  expect(failed).toContain("request the deploy again");
  const ok = deployResultMessage(
    request({ status: "succeeded", exitCode: 0, urls: ["https://app.vercel.app"] }),
  );
  expect(ok).toContain("succeeded (exit 0)");
  expect(ok).toContain("URLs: https://app.vercel.app");
  expect(deployResultMessage(request({ status: "denied" }))).toContain("was denied");
});

it("puts a remote chat with a pending deploy in Fleet's Needs you", () => {
  const session = {
    ...newSession("claude", "remote://env/home/me/app"),
    title: "Ship it",
    deployRequests: [request(), request({ id: "done", status: "succeeded" })],
  };
  expect(pendingDeploys(session.deployRequests).map((entry) => entry.id)).toEqual(["abc12345"]);
  const fleet = buildFleet([session]);
  expect(fleet.needsYou).toHaveLength(1);
  expect(fleet.needsYou[0].deploys?.map((entry) => entry.id)).toEqual(["abc12345"]);
  expect(countNeedsYou([session])).toBe(1);
  const answered = { ...session, deployRequests: [request({ status: "denied" })] };
  expect(buildFleet([answered]).needsYou).toHaveLength(0);
});
