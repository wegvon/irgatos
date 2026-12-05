// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { beforeAll, beforeEach, expect, test } from "vitest";

/** The page script the browser runs, as it ships. */
const script = readFileSync("src-tauri/src/browser_agent.js", "utf8");

type Agent = {
  fillLogin: (
    username: string,
    password: string,
    hosts: string[],
    options: Record<string, unknown>,
  ) => string;
};

const HOSTS = ["example.com", "*.example.com"];

function fill(options: Record<string, unknown> = {}) {
  const agent = (globalThis as unknown as { __irgatAgent: Agent }).__irgatAgent;
  return JSON.parse(agent.fillLogin("ada", "s3cret!", HOSTS, options)) as {
    ok: boolean;
    error?: string;
    result?: { filled: string[]; submitted: boolean; step: string | null };
  };
}

const value = (selector: string) =>
  document.querySelector<HTMLInputElement>(selector)!.value;

beforeAll(() => {
  // happy-dom lays nothing out; every element counts as on screen.
  Element.prototype.getBoundingClientRect = () =>
    ({ width: 100, height: 20, top: 0, left: 0, bottom: 20, right: 100 }) as DOMRect;
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(
    "https://app.example.com/login",
  );
  new Function(script)();
});

beforeEach(() => {
  document.body.innerHTML = "";
});

test("fills username and password on one page", () => {
  document.body.innerHTML = `<form><input type="email" name="email"><input type="password" name="pw"></form>`;
  const done = fill({ code: "123456" });
  expect(done.result?.filled).toEqual(["username", "password"]);
  expect(done.result?.step).toBe("password");
  expect(value("[name=email]")).toBe("ada");
  expect(value("[name=pw]")).toBe("s3cret!");
});

test("a username page fills only the username", () => {
  document.body.innerHTML = `<form><input type="text" name="identifier"></form>`;
  const done = fill({ code: "123456" });
  expect(done.result).toMatchObject({ filled: ["username"], step: "username" });
});

test("a one-time code page gets the code, not the username", () => {
  document.body.innerHTML = `<form><input type="text" autocomplete="one-time-code" name="x"></form>`;
  const done = fill({ code: "123456" });
  expect(done.result).toMatchObject({ filled: ["code"], step: "code" });
  expect(value("[name=x]")).toBe("123456");
});

test("a code field is found by its name", () => {
  document.body.innerHTML = `<form><input type="tel" name="totpCode"></form>`;
  expect(fill({ code: "654321" }).result?.filled).toEqual(["code"]);
  expect(value("[name=totpCode]")).toBe("654321");
});

test("six single boxes get one digit each", () => {
  document.body.innerHTML = `<form>${Array.from({ length: 6 }, (_, i) => `<input type="text" maxlength="1" id="d${i}">`).join("")}</form>`;
  expect(fill({ code: "123456" }).result?.filled).toEqual(["code"]);
  expect(Array.from({ length: 6 }, (_, i) => value(`#d${i}`)).join("")).toBe("123456");
});

test("a code page without a saved code fills nothing and says so", () => {
  document.body.innerHTML = `<form><input type="text" name="otp"></form>`;
  const done = fill({});
  expect(done.ok).toBe(false);
  expect(done.error).toContain("one-time code");
  expect(value("[name=otp]")).toBe("");
});

test("a step already done is not filled again", () => {
  document.body.innerHTML = `<form><input type="email" name="email"><input type="password" name="pw"></form>`;
  const done = fill({ allow: ["code"], quiet: true, code: "123456" });
  expect(done.result?.filled).toEqual([]);
  expect(value("[name=pw]")).toBe("");
});

test("a postal code is not a one-time code", () => {
  document.body.innerHTML = `<form><input type="text" name="postal_code"></form>`;
  const done = fill({ code: "123456", quiet: true });
  expect(done.result?.filled).not.toContain("code");
});

test("another site gets nothing", () => {
  document.body.innerHTML = `<form><input type="password" name="pw"></form>`;
  const agent = (globalThis as unknown as { __irgatAgent: Agent }).__irgatAgent;
  const done = JSON.parse(agent.fillLogin("ada", "s3cret!", ["other.com"], {}));
  expect(done.ok).toBe(false);
  expect(value("[name=pw]")).toBe("");
});
