// @vitest-environment jsdom
/**
 * tabOrder.ts contract (GUI fix #31): localStorage round-trip, corruption
 * degradation, and the pure reorder/drop helpers — including the adversarial
 * edges (empty orders, duplicate/unknown ids, drop-on-self, storage blocked).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyTabOrder, loadTabOrder, moveBefore, saveTabOrder } from "./tabOrder";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("load/save round-trip", () => {
  it("returns [] when unset", () => {
    expect(loadTabOrder()).toEqual([]);
  });

  it("round-trips a saved order", () => {
    saveTabOrder(["b", "a", "c"]);
    expect(loadTabOrder()).toEqual(["b", "a", "c"]);
  });

  it("corrupt JSON degrades to []", () => {
    localStorage.setItem("nv.editor.tabOrder", "{not json");
    expect(loadTabOrder()).toEqual([]);
  });

  it("non-array JSON degrades to []", () => {
    localStorage.setItem("nv.editor.tabOrder", '{"a":1}');
    expect(loadTabOrder()).toEqual([]);
  });

  it("filters non-string entries out of a saved array", () => {
    localStorage.setItem("nv.editor.tabOrder", JSON.stringify(["a", 3, null, "b"]));
    expect(loadTabOrder()).toEqual(["a", "b"]);
  });

  it("saveTabOrder swallows storage failures", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    expect(() => saveTabOrder(["a"])).not.toThrow();
  });
});

describe("applyTabOrder", () => {
  const tabs = [{ id: "a" }, { id: "b" }, { id: "c" }];

  it("empty order returns the tabs unchanged", () => {
    expect(applyTabOrder(tabs, [])).toEqual(tabs);
  });

  it("orders known ids first, in saved order", () => {
    expect(applyTabOrder(tabs, ["c", "a"]).map((t) => t.id)).toEqual(["c", "a", "b"]);
  });

  it("duplicate ids in the order are ignored", () => {
    expect(applyTabOrder(tabs, ["c", "c", "a"]).map((t) => t.id)).toEqual(["c", "a", "b"]);
  });

  it("unknown ids in the order are dropped", () => {
    expect(applyTabOrder(tabs, ["ghost", "b"]).map((t) => t.id)).toEqual(["b", "a", "c"]);
  });

  it("all-unknown order keeps the original order", () => {
    expect(applyTabOrder(tabs, ["x", "y"]).map((t) => t.id)).toEqual(["a", "b", "c"]);
  });
});

describe("moveBefore", () => {
  it("moves the dragged id before the target", () => {
    expect(moveBefore(["a", "b", "c"], "c", "a")).toEqual(["c", "a", "b"]);
  });

  it("drop on self is a no-op", () => {
    expect(moveBefore(["a", "b"], "a", "a")).toEqual(["a", "b"]);
  });

  it("unknown target leaves the order untouched", () => {
    expect(moveBefore(["a", "b"], "a", "zz")).toEqual(["a", "b"]);
  });

  it("dragging the last tab to the front works", () => {
    expect(moveBefore(["a", "b", "c"], "c", "a")).toEqual(["c", "a", "b"]);
  });
});