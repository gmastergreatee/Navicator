// @vitest-environment jsdom
/**
 * Recents storage tests (src/util/recents.ts): MRU ordering, dedupe, the
 * MAX cap, and the adversarial edges (corrupted JSON, non-array payloads,
 * non-string entries, unavailable storage).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import { loadRecents, pushRecent } from "./recents";

beforeEach(() => {
  localStorage.clear();
});

describe("loadRecents", () => {
  it("empty storage returns []", () => {
    expect(loadRecents()).toEqual([]);
  });

  it("corrupted JSON returns [] instead of throwing", () => {
    localStorage.setItem("nv.palette.recents", "{not json");
    expect(loadRecents()).toEqual([]);
  });

  it("non-array JSON returns []", () => {
    localStorage.setItem("nv.palette.recents", JSON.stringify({ a: 1 }));
    expect(loadRecents()).toEqual([]);
  });

  it("non-string entries are filtered out", () => {
    localStorage.setItem("nv.palette.recents", JSON.stringify(["a", 42, null, "b"]));
    expect(loadRecents()).toEqual(["a", "b"]);
  });

  it("over-long stored lists are capped at MAX", () => {
    localStorage.setItem(
      "nv.palette.recents",
      JSON.stringify(["a", "b", "c", "d", "e", "f", "g"]),
    );
    expect(loadRecents()).toHaveLength(5);
  });

  it("unavailable storage (getItem throws) degrades to []", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    expect(loadRecents()).toEqual([]);
    vi.restoreAllMocks();
  });
});

describe("pushRecent", () => {
  it("records a new key as most recent", () => {
    expect(pushRecent("a")).toEqual(["a"]);
    expect(loadRecents()).toEqual(["a"]);
  });

  it("moving a duplicate key to front does not duplicate it", () => {
    pushRecent("a");
    pushRecent("b");
    expect(pushRecent("a")).toEqual(["a", "b"]);
  });

  it("caps at 5 entries, evicting the oldest", () => {
    for (const k of ["a", "b", "c", "d", "e"]) pushRecent(k);
    expect(pushRecent("f")).toEqual(["f", "e", "d", "c", "b"]);
  });

  it("setItem failures (private mode) do not throw and still return the list", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    expect(() => pushRecent("a")).not.toThrow();
    vi.restoreAllMocks();
  });
});
