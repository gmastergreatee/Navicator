// @vitest-environment jsdom
/**
 * Ctrl+Tab cycling derivation (src/editor/tabCycle.ts), GUI fix #39:
 * - walks the tab-bar order (the persisted drag order wins over insertion),
 *   wrapping at both ends; `backwards` walks the other way;
 * - fewer than two tabs → null (caller leaves the key unhandled);
 * - an active id that is not in the list starts from the first (or last,
 *   when backwards) tab instead of throwing.
 *
 * localStorage is the real jsdom one; each test seeds a known tab order.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { cycleTabId } from "./tabCycle";
import { saveTabOrder } from "./tabOrder";
import type { EditorTabState } from "./workspace";

function tab(id: string, connectionId = "c1"): EditorTabState {
  return {
    id,
    kind: "editor",
    name: id,
    connectionId,
    sqlText: "",
    dirty: false,
    filePath: null,
    saveError: null,
  } as EditorTabState;
}

const TABS = [tab("a"), tab("b"), tab("c")];

beforeEach(() => {
  localStorage.clear();
});

describe("cycleTabId", () => {
  it("advances forward and wraps at the end", () => {
    expect(cycleTabId(TABS, "a", false)).toBe("b");
    expect(cycleTabId(TABS, "b", false)).toBe("c");
    expect(cycleTabId(TABS, "c", false)).toBe("a");
  });

  it("retreats backwards and wraps at the start", () => {
    expect(cycleTabId(TABS, "b", true)).toBe("a");
    expect(cycleTabId(TABS, "a", true)).toBe("c");
    expect(cycleTabId(TABS, "c", true)).toBe("b");
  });

  it("follows the persisted drag order, not insertion order", () => {
    saveTabOrder(["c", "a", "b"]);
    expect(cycleTabId(TABS, "a", false)).toBe("b");
    expect(cycleTabId(TABS, "b", false)).toBe("c");
    expect(cycleTabId(TABS, "c", false)).toBe("a");
  });

  it("a stale order entry is dropped; the remainder keeps its order", () => {
    saveTabOrder(["z", "b"]); // "z" is unknown; "b" jumps ahead of "a"/"c"
    expect(cycleTabId(TABS, "b", false)).toBe("a");
  });

  it("returns null when there is nothing to cycle", () => {
    expect(cycleTabId([], "a", false)).toBeNull();
    expect(cycleTabId([tab("solo")], "solo", false)).toBeNull();
    expect(cycleTabId([tab("solo")], null, true)).toBeNull();
  });

  it("starts from the first (or last) tab when the active id is unknown", () => {
    expect(cycleTabId(TABS, null, false)).toBe("a");
    expect(cycleTabId(TABS, "ghost", true)).toBe("c");
    expect(cycleTabId(TABS, undefined as never, false)).toBe("a");
  });
});
