// @vitest-environment jsdom
/**
 * R1.4 output-mode persistence (src/editor/outputMode.ts): per-connection
 * localStorage with grid as the safe default. jsdom provides localStorage;
 * keys are cleared between tests.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { getOutputMode, setOutputMode } from "./outputMode";

describe("outputMode", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("defaults to grid for an untouched connection", () => {
    expect(getOutputMode("conn-x")).toBe("grid");
  });

  it("round-trips text and file per connection", () => {
    setOutputMode("conn-a", "text");
    setOutputMode("conn-b", "file");
    expect(getOutputMode("conn-a")).toBe("text");
    expect(getOutputMode("conn-b")).toBe("file");
    expect(getOutputMode("conn-z")).toBe("grid"); // untouched stays grid
  });

  it("ignores unreadable/garbage values", () => {
    localStorage.setItem("navicator.outputMode.conn-g", "banana");
    expect(getOutputMode("conn-g")).toBe("grid");
  });

  it("degrades to grid when storage throws", () => {
    const spy = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new Error("blocked");
      });
    expect(getOutputMode("conn-t")).toBe("grid");
    spy.mockRestore();
  });
});