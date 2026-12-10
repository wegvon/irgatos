// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Composer } from "./Composer";
import { IrgatComposer } from "../../irgats/ui/IrgatComposer";
import { clearComposerDraft } from "../model/draftCache";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original()),
  invoke,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }),
}));
vi.mock("../../source-control/hooks/useProjectBranches", () => ({
  useProjectBranchesState: () => ({ settled: true }),
}));

const window = {
  pid: 42,
  window_id: 19,
  app_name: "TextEdit",
  title: "Scratch document",
};
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  clearComposerDraft("app-test");
  invoke.mockReset().mockImplementation(async (command, args) => {
    if (command === "computer_use_selected") return null;
    if (command === "computer_use_windows") return [window];
    if (command === "computer_use_select")
      return { window: args.window, allowControl: args.allowControl };
    if (command === "claude_mcp_list") return "";
    return [];
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it.each(["irgat", "session"])(
  "shares a window, enables control, submits and stops from the %s composer",
  async (kind) => {
    const submit = vi.fn(() => true);
    const stop = vi.fn();
    await act(async () =>
      root.render(
        kind === "irgat"
          ? createElement(IrgatComposer, {
              sessionId: "app-test",
              name: "Onna",
              busy: true,
              onSubmit: submit,
              onStop: stop,
            })
          : createElement(Composer, {
              sessionId: "app-test",
              harness: "codex",
              model: "",
              runtimeMode: "supervised",
              executionCwd: "~",
              initialDraft: "",
              hideTopBar: true,
              onFocus: vi.fn(),
              onCwdChange: vi.fn(),
              onModelChange: vi.fn(),
              onRuntimeModeChange: vi.fn(),
              onSubmit: submit,
              onStop: stop,
              busy: true,
            }),
      ),
    );
    const field = container.querySelector<HTMLTextAreaElement>(
      kind === "irgat"
        ? '[aria-label="Message Onna"]'
        : 'textarea:not([aria-hidden="true"])',
    )!;
    await act(async () => {
      field.focus();
      if (kind === "irgat") {
        const props = Object.entries(field).find(([key]) =>
          key.startsWith("__reactProps"),
        )![1];
        props.onChange({ target: { value: "@Text", selectionStart: 5 } });
      } else {
        field.setRangeText("@Text", 0, field.value.length, "end");
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    expect(
      container.querySelector('[aria-label="Open application windows"]')
        ?.textContent,
    ).toContain("TextEdit");
    await act(async () =>
      field.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(field.value).toContain("@app/TextEdit");
    expect(submit).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith("computer_use_select", {
      sessionId: "app-test",
      window,
      allowControl: false,
    });
    const access = container.querySelector("[data-window-access]")!;
    expect(access.getAttribute("data-window-access")).toBe("view");
    expect(
      container.querySelector("[data-shared-app-window]")?.textContent,
    ).toContain("cannot click or type");
    const allow = [...access.querySelectorAll("button")].find(
      (button) => button.textContent === "Allow control",
    )!;
    expect(allow.getAttribute("aria-pressed")).toBe("false");
    await act(async () => allow.click());
    expect(invoke).toHaveBeenCalledWith("computer_use_select", {
      sessionId: "app-test",
      window,
      allowControl: true,
    });
    expect(access.getAttribute("data-window-access")).toBe("control");
    expect(allow.getAttribute("aria-pressed")).toBe("true");
    await act(async () =>
      field.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(submit.mock.calls[0][0]).toContain("@app/TextEdit");
    expect(container.querySelector("[data-shared-app-window]")).not.toBeNull();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[aria-label="Stop application control"]',
        )!
        .click(),
    );
    expect(stop).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledWith("computer_use_revoke", {
      sessionId: "app-test",
    });
    expect(container.querySelector("[data-shared-app-window]")).toBeNull();
  },
);

it.each(["irgat", "session"])(
  "shares with control in one click and lists only windows for @app/ in the %s composer",
  async (kind) => {
    await act(async () =>
      root.render(
        kind === "irgat"
          ? createElement(IrgatComposer, {
              sessionId: "app-test",
              name: "Onna",
              onSubmit: vi.fn(),
            })
          : createElement(Composer, {
              sessionId: "app-test",
              harness: "codex",
              model: "",
              runtimeMode: "supervised",
              executionCwd: "~",
              initialDraft: "",
              hideTopBar: true,
              onFocus: vi.fn(),
              onCwdChange: vi.fn(),
              onModelChange: vi.fn(),
              onRuntimeModeChange: vi.fn(),
              onSubmit: vi.fn(),
            }),
      ),
    );
    const field = container.querySelector<HTMLTextAreaElement>(
      kind === "irgat"
        ? '[aria-label="Message Onna"]'
        : 'textarea:not([aria-hidden="true"])',
    )!;
    await act(async () => {
      field.focus();
      if (kind === "irgat") {
        const props = Object.entries(field).find(([key]) =>
          key.startsWith("__reactProps"),
        )![1];
        props.onChange({ target: { value: "@app/Text", selectionStart: 9 } });
      } else {
        field.setRangeText("@app/Text", 0, field.value.length, "end");
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    const picker = container.querySelector("[data-app-window-picker]")!;
    expect(picker.textContent).toContain("TextEdit");
    // Only the window list shows: no empty file or mention list above it.
    expect(picker.parentElement!.children).toHaveLength(1);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[aria-label="Share and allow control of TextEdit"]',
        )!
        .click(),
    );
    expect(invoke).toHaveBeenCalledWith("computer_use_select", {
      sessionId: "app-test",
      window,
      allowControl: true,
    });
    expect(field.value).toContain("@app/TextEdit");
    expect(
      container
        .querySelector("[data-window-access]")
        ?.getAttribute("data-window-access"),
    ).toBe("control");
  },
);

function sessionComposer(executionCwd = "~") {
  return createElement(Composer, {
    sessionId: "app-test",
    harness: "codex",
    model: "",
    runtimeMode: "supervised",
    executionCwd,
    initialDraft: "",
    hideTopBar: true,
    onFocus: vi.fn(),
    onCwdChange: vi.fn(),
    onModelChange: vi.fn(),
    onRuntimeModeChange: vi.fn(),
    onSubmit: vi.fn(),
  });
}

async function typeMention(text: string) {
  const field = container.querySelector<HTMLTextAreaElement>(
    'textarea:not([aria-hidden="true"])',
  )!;
  await act(async () => {
    field.focus();
    field.setRangeText(text, 0, field.value.length, "end");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return field;
}

it("shares with control from the keyboard with Cmd+Enter", async () => {
  await act(async () => root.render(sessionComposer()));
  const field = await typeMention("@app/Text");
  await act(async () =>
    field.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
  expect(invoke).toHaveBeenCalledWith("computer_use_select", {
    sessionId: "app-test",
    window,
    allowControl: true,
  });
});

it("still ranks files in a project's app/ folder when no window matches", async () => {
  const project = "/tmp/irgatos-app-folder-project";
  invoke.mockImplementation(async (command) => {
    if (command === "computer_use_selected") return null;
    if (command === "computer_use_windows") return [window];
    if (command === "list_project_files")
      return [
        {
          name: "page.tsx",
          path: `${project}/app/page.tsx`,
          relative: "app/page.tsx",
        },
      ];
    if (command === "claude_mcp_list") return "";
    return [];
  });
  await act(async () => root.render(sessionComposer(project)));
  await typeMention("@app/page");
  await act(async () => {});
  expect(
    container.querySelector("[data-mention-picker]")?.textContent,
  ).toContain("page.tsx");
});
