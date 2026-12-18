// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}));
const fieldProps = vi.fn();
vi.mock("./irgatPanelParts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./irgatPanelParts")>()),
  FileField: (props: Record<string, unknown>) => {
    fieldProps(props);
    return null;
  },
}));
import { PersonnelPage } from "./IrgatFilePages";
import {
  PERSONNEL_MAX_BYTES,
  saveIrgatFile,
  type IrgatFiles,
} from "../model/irgatFiles";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  invoke.mockReset();
  fieldProps.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const files = {
  id: "irgat",
  dir: "/data/irgat",
  soul: "",
  soulHash: "",
  memory: "",
  memoryHash: "",
  memoryPath: "/data/irgat/MEMORY.md",
  state: "",
  stateHash: "s",
  playbook: "",
  playbookHash: "p",
  personnel: "## Staff may\n- check orders",
  personnelHash: "h-personnel",
  topics: [],
} satisfies IrgatFiles;

it("edits PERSONNEL.md over its own hash with the 24 KB cap", () => {
  act(() =>
    root.render(
      createElement(PersonnelPage, {
        irgatId: "irgat",
        agent: { name: "Ada", mascot: "", color: "", projects: [] },
        files,
      }),
    ),
  );
  expect(
    container.querySelector('[data-irgat-live-file="personnel"]'),
  ).not.toBeNull();
  expect(fieldProps).toHaveBeenLastCalledWith(
    expect.objectContaining({
      irgatId: "irgat",
      file: "personnel",
      value: files.personnel,
      hash: "h-personnel",
      maxBytes: PERSONNEL_MAX_BYTES,
    }),
  );
});

it("saves the personnel file to PERSONNEL.md", async () => {
  invoke.mockResolvedValue("next-hash");
  await expect(
    saveIrgatFile("irgat", "personnel", "rules", "h-personnel"),
  ).resolves.toBe("next-hash");
  expect(invoke).toHaveBeenCalledWith(
    "irgat_save",
    expect.objectContaining({
      path: "PERSONNEL.md",
      text: "rules",
      expectedHash: "h-personnel",
    }),
  );
});
