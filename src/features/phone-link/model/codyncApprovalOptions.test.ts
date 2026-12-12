import { expect, it } from "vitest";
import type { FleetRequest } from "../../fleet/model/fleet";
import type { WebBlock } from "../../web-access/model/protocol";
import { blockEntry } from "./codync";

const block = { id: "b", role: "approval", text: "git push", approval: { requestId: 7 } } as WebBlock;
const names = (request: FleetRequest) =>
  (blockEntry("bot", block, 1, 1, [request])?.data as { options: { name: string }[] }).options.map(
    (option) => option.name,
  );

it("names the phone's third choice after what it trusts", () => {
  const base = { kind: "approval", requestId: 7, label: "git push" } as const;
  expect(names(base)).toEqual(["Allow", "Allow all in this chat", "Deny"]);
  expect(names({ ...base, irgatHabit: { id: "h1", name: "Sabah" } })).toEqual([
    "Allow",
    "Always allow",
    "Deny",
  ]);
  expect(names({ ...base, irgatHabit: { id: "task:t1", name: "Task" } })).toEqual([
    "Allow",
    "Allow this run",
    "Deny",
  ]);
});
