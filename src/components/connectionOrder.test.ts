/**
 * Pure drag-order derivation (src/components/connectionOrder.ts), GUI fix
 * #40: insert-before semantics, self-drop no-op, append on null/unknown
 * target, unknown dragged id untouched, empty/single lists, no mutation.
 */

import { describe, expect, it } from "vitest";
import { moveId } from "./connectionOrder";

const IDS = ["a", "b", "c"];

describe("moveId", () => {
  it("inserts the dragged id immediately before the target", () => {
    expect(moveId(IDS, "c", "a")).toEqual(["c", "a", "b"]);
    expect(moveId(IDS, "a", "c")).toEqual(["b", "a", "c"]);
    expect(moveId(IDS, "b", "a")).toEqual(["b", "a", "c"]);
  });

  it("dropping onto the row itself is a no-op", () => {
    expect(moveId(IDS, "b", "b")).toEqual(IDS);
  });

  it("an unknown dragged id leaves the order untouched and does not mutate", () => {
    const src = [...IDS];
    expect(moveId(src, "ghost", "a")).toEqual(IDS);
    // Input array is never mutated.
    expect(src).toEqual(IDS);
  });

  it("null or an unknown target appends to the end", () => {
    expect(moveId(IDS, "a", null)).toEqual(["b", "c", "a"]);
    expect(moveId(IDS, "a", "ghost")).toEqual(["b", "c", "a"]);
  });

  it("handles single-row and empty lists", () => {
    expect(moveId(["solo"], "solo", null)).toEqual(["solo"]);
    expect(moveId([], "a", "b")).toEqual([]);
    expect(moveId([], "ghost", null)).toEqual([]);
  });
});