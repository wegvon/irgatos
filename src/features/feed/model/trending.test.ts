import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newReposFor, repoParts, takeNewRepos, type TrendingRepo } from "./trending";

const repo = (fullName: string): TrendingRepo => ({
  fullName,
  url: `https://github.com/${fullName}`,
  description: "",
  language: "",
  languageColor: "",
  stars: 0,
  forks: 0,
  periodStars: 0,
});

describe("trending repositories", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("marks repositories that joined the list since the last look", () => {
    expect(takeNewRepos("daily", "", [repo("a/one"), repo("b/two")]).size).toBe(
      0,
    );
    const fresh = takeNewRepos("daily", "", [repo("b/two"), repo("c/three")]);
    expect([...fresh]).toEqual(["c/three"]);
    // Each period and language keeps its own memory.
    expect(takeNewRepos("weekly", "", [repo("z/z")]).size).toBe(0);
    expect(takeNewRepos("daily", "rust", [repo("z/z")]).size).toBe(0);
    expect(
      takeNewRepos("daily", "", [repo("b/two"), repo("c/three")]).size,
    ).toBe(0);
  });

  it("keeps a page's New badges when the tab is shown again", () => {
    newReposFor("monthly", "go", { repos: [repo("a/one")], fetchedAt: 1 });
    const page = { repos: [repo("a/one"), repo("b/two")], fetchedAt: 2 };
    expect([...newReposFor("monthly", "go", page)]).toEqual(["b/two"]);
    // Switching away and back hands over the same page: the badge stays.
    expect([...newReposFor("monthly", "go", page)]).toEqual(["b/two"]);
    // A fresh read compares with what was last shown.
    expect(newReposFor("monthly", "go", { ...page, fetchedAt: 3 }).size).toBe(0);
  });

  it("splits owner and name", () => {
    expect(repoParts("owner/name")).toEqual({ owner: "owner", name: "name" });
    expect(repoParts("lonely")).toEqual({ owner: "", name: "lonely" });
  });
});
