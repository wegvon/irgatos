import { expect, it } from "vitest";
import { certErrorNote, certKey } from "./trustedCerts";

it("keys a page by lowercase host and port, as the native store does", () => {
  expect(certKey("https://185.98.60.9:8007/#/dashboard")).toBe(
    "185.98.60.9:8007",
  );
  expect(certKey("https://PVE.Example.lan:8006/")).toBe("pve.example.lan:8006");
  expect(certKey("https://idrac.local/login")).toBe("idrac.local:443");
  expect(certKey("https://[::1]:9443/")).toBe("[::1]:9443");
});

it("has no key for pages without a certificate", () => {
  for (const url of [null, "", "http://185.98.60.9:8007/", "about:blank", "x"])
    expect(certKey(url)).toBeNull();
});

it("tells agents the user must trust the server", () => {
  expect(certErrorNote("185.98.60.9:8007")).toContain("Trust & Continue");
  expect(certErrorNote("185.98.60.9:8007")).toContain("185.98.60.9:8007");
});
