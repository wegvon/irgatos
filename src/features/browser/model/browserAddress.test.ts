import { describe, expect, it } from "vitest";
import { displayAddress, resolveAddress } from "./browserAddress";

describe("resolveAddress", () => {
  it("keeps full web addresses", () => {
    expect(resolveAddress(" https://example.com/a?b=1 ")).toEqual({
      url: "https://example.com/a?b=1",
    });
    expect(resolveAddress("HTTP://Example.com")).toEqual({
      url: "http://example.com/",
    });
  });

  it("opens bare hosts over HTTPS and loopback servers over HTTP", () => {
    expect(resolveAddress("github.com/hardbeat920")).toEqual({
      url: "https://github.com/hardbeat920",
    });
    expect(resolveAddress("docs.example.co.uk:8443")).toEqual({
      url: "https://docs.example.co.uk:8443/",
    });
    expect(resolveAddress("localhost:3000/app")).toEqual({
      url: "http://localhost:3000/app",
    });
    expect(resolveAddress("127.0.0.1:5173")).toEqual({
      url: "http://127.0.0.1:5173/",
    });
  });

  it("opens bare IP addresses and host:port servers over HTTP", () => {
    expect(resolveAddress("http://100.64.237.24:8088/")).toEqual({
      url: "http://100.64.237.24:8088/",
    });
    expect(resolveAddress("100.64.237.24:8088")).toEqual({
      url: "http://100.64.237.24:8088/",
    });
    expect(resolveAddress("185.98.60.15:8088/path")).toEqual({
      url: "http://185.98.60.15:8088/path",
    });
    expect(resolveAddress("192.168.1.5")).toEqual({
      url: "http://192.168.1.5/",
    });
    expect(resolveAddress("192.168.1.10/login")).toEqual({
      url: "http://192.168.1.10/login",
    });
    expect(resolveAddress("memorybear:8088")).toEqual({
      url: "http://memorybear:8088/",
    });
  });

  it("searches for anything that isn't an address", () => {
    expect(resolveAddress("tauri child webview")).toEqual({
      url: "https://www.google.com/search?q=tauri%20child%20webview",
    });
    expect(resolveAddress("readme")).toEqual({
      url: "https://www.google.com/search?q=readme",
    });
    expect(resolveAddress("999.1.1.1")).toEqual({
      url: "https://www.google.com/search?q=999.1.1.1",
    });
    expect(resolveAddress("999.999.999.999")).toEqual({
      url: "https://www.google.com/search?q=999.999.999.999",
    });
    expect(resolveAddress("100.64.237.24:99999")).toEqual({
      url: "https://www.google.com/search?q=100.64.237.24%3A99999",
    });
  });

  it("refuses other schemes and ignores blank input", () => {
    for (const value of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "javascript:0",
      "tel:1234",
      "tauri://localhost",
    ]) {
      expect(resolveAddress(value)).toHaveProperty("error");
    }
    expect(resolveAddress("https://")).toHaveProperty("error");
    expect(resolveAddress("   ")).toBeNull();
  });
});

describe("displayAddress", () => {
  it("drops the trailing slash on a bare origin only", () => {
    expect(displayAddress("https://example.com/")).toBe("https://example.com");
    expect(displayAddress("https://example.com/a/")).toBe(
      "https://example.com/a/",
    );
    expect(displayAddress("about:blank")).toBe("about:blank");
  });
});
