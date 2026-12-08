import { expect, it } from "vitest";
import { claimMacToolsHint, macToolsContext } from "./macTools";

it("names only installed tools and adds each tool's rule", () => {
  const text = macToolsContext("irgatos app", new Set(["coolify", "stripe", "treg", "op", "gitleaks"]));
  expect(text).toMatch(/^<irgatos_tools>/);
  expect(text).toContain("safely: coolify, stripe, treg.");
  expect(text).not.toContain("wrangler");
  expect(text).toContain("--live");
  expect(text).toContain("billed per call");
  expect(text).toContain('{"onePassword":true}');
  expect(text).toContain("--no-verify");
});

it("leaves out what is missing and says nothing without tools", () => {
  const text = macToolsContext("irgatos app", new Set(["gh"]));
  expect(text).toContain('"tool":"gh"');
  expect(text).not.toContain("Stripe");
  expect(text).not.toContain("treg");
  expect(text).not.toContain("1Password");
  expect(macToolsContext("irgatos app", new Set())).toBe("");
});

it("tells each session once", () => {
  expect(claimMacToolsHint("s1")).toBe(true);
  expect(claimMacToolsHint("s1")).toBe(false);
  expect(claimMacToolsHint("s2")).toBe(true);
});

it("tells agents how to use the Supabase CLI against hosted projects", () => {
  const text = macToolsContext("irgatos app", new Set(["supabase"]));
  expect(text).toContain("--remote");
  expect(text).toContain("--read-only");
  expect(text).toContain("--yes");
  expect(macToolsContext("irgatos app", new Set(["gh"]))).not.toContain("Supabase");
});
