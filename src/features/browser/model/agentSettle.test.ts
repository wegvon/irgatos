// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { beforeAll, expect, test } from "vitest";

/** The page script the browser runs, as it ships. */
const script = readFileSync("src-tauri/src/browser_agent.js", "utf8");

type Agent = {
  click: (target: Record<string, unknown>) => string;
  changed: (options?: Record<string, unknown>) => string;
};

type Page = { url: string; changed?: string; unchanged?: boolean };

const agent = () =>
  (globalThis as unknown as { __irgatAgent: Agent }).__irgatAgent;

const look = (options?: Record<string, unknown>) =>
  (JSON.parse(agent().changed(options)) as { result: Page }).result;

beforeAll(() => {
  // happy-dom lays nothing out; every element counts as on screen.
  Element.prototype.getBoundingClientRect = () =>
    ({ width: 100, height: 20, top: 0, left: 0, bottom: 20, right: 100 }) as DOMRect;
  new Function(script)();
});

test("an early look keeps the page from before the action until it changes", () => {
  document.body.innerHTML = `<main><p>Inbox</p><button id="go">Load more</button></main>`;
  expect(JSON.parse(agent().click({ selector: "#go" })).ok).toBe(true);

  expect(look({ keep: true }).unchanged).toBe(true);
  expect(look({ keep: true }).unchanged).toBe(true);

  document.querySelector("main")!.insertAdjacentHTML("beforeend", "<p>Older mail</p>");
  const page = look({ keep: true });
  expect(page.unchanged).toBeUndefined();
  expect(page.changed).toContain("Older mail");
  // The comparison was used up.
  expect(look().changed).toBeUndefined();
});

test("the last look reports an unchanged page as such", () => {
  document.body.innerHTML = `<main><button id="go">Nothing</button></main>`;
  agent().click({ selector: "#go" });
  const page = look();
  expect(page.unchanged).toBeUndefined();
  expect(page.changed).toContain("nothing visible changed yet");
});
