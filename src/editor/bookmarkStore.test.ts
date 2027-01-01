/**
 * Query bookmark store contract (src/editor/bookmarkStore.ts, roadmap R1.7):
 * save persists a trimmed-name bookmark under `query.bookmarks` via
 * settings_set; load rehydrates it (corrupt/foreign documents load as empty,
 * never throw); remove drops one entry by id (unknown ids no-op); empty
 * names are refused; parseBookmarks keeps only well-formed entries in order.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const settingsGetMock = vi.hoisted(() => vi.fn());
const settingsSetMock = vi.hoisted(() => vi.fn());
vi.mock("../api", () => ({
  settingsGet: (...a: unknown[]) => settingsGetMock(...a),
  settingsSet: (...a: unknown[]) => settingsSetMock(...a),
}));

import { bookmarkStore, parseBookmarks } from "./bookmarkStore";

beforeEach(() => {
  bookmarkStore.reset();
  settingsGetMock.mockReset();
  settingsSetMock.mockResolvedValue(undefined);
});

describe("parseBookmarks", () => {
  it("keeps only well-formed entries, in order", () => {
    const out = parseBookmarks([
      { id: "a", name: "A", sqlText: "SELECT 1", connectionId: "c", createdAt: 1 },
      "garbage",
      null,
      { id: "b", name: 42, sqlText: "SELECT 2", connectionId: "c", createdAt: 2 },
      { id: "c", name: "C", sqlText: "SELECT 3", connectionId: "c", createdAt: 3 },
    ]);
    expect(out.map((b) => b.id)).toEqual(["a", "c"]);
  });

  it("a non-array document loads as empty", () => {
    expect(parseBookmarks("not an array")).toEqual([]);
    expect(parseBookmarks(null)).toEqual([]);
    expect(parseBookmarks(undefined)).toEqual([]);
  });

  it("drops entries with missing or wrongly-typed fields", () => {
    expect(
      parseBookmarks([
        { id: "a", name: "A", sqlText: "x" }, // no connectionId/createdAt
        { id: "b", name: "B", sqlText: "y", connectionId: "c", createdAt: "5" }, // string createdAt
      ]),
    ).toEqual([]);
  });
});

describe("save", () => {
  it("stores the bookmark and persists it under query.bookmarks", async () => {
    const bm = await bookmarkStore.save("  My Query  ", "SELECT 42", "conn1");
    expect(bm).not.toBeNull();
    expect(bm?.name).toBe("My Query");
    expect(bm?.sqlText).toBe("SELECT 42");
    expect(bm?.connectionId).toBe("conn1");
    expect(bookmarkStore.getState()).toHaveLength(1);
    expect(settingsSetMock).toHaveBeenCalledWith("query.bookmarks", [
      {
        id: bm?.id,
        name: "My Query",
        sqlText: "SELECT 42",
        connectionId: "conn1",
        createdAt: bm?.createdAt,
      },
    ]);
  });

  it("refuses empty and whitespace-only names", async () => {
    expect(await bookmarkStore.save("", "SELECT 1", "conn1")).toBeNull();
    expect(await bookmarkStore.save("   ", "SELECT 1", "conn1")).toBeNull();
    expect(bookmarkStore.getState()).toEqual([]);
    expect(settingsSetMock).not.toHaveBeenCalled();
  });

  it("duplicate names are allowed (ids stay unique)", async () => {
    const a = await bookmarkStore.save("dup", "SELECT 1", "conn1");
    const b = await bookmarkStore.save("dup", "SELECT 2", "conn1");
    expect(a?.id).not.toBe(b?.id);
    expect(bookmarkStore.getState()).toHaveLength(2);
  });

  it("a failing persistence write does not break the in-memory list", async () => {
    settingsSetMock.mockRejectedValue(new Error("disk gone"));
    const bm = await bookmarkStore.save("x", "SELECT 1", "conn1");
    expect(bm).not.toBeNull();
    expect(bookmarkStore.getState()).toHaveLength(1);
  });
});

describe("load", () => {
  it("rehydrates a persisted document", async () => {
    settingsGetMock.mockResolvedValue([
      { id: "a", name: "A", sqlText: "SELECT 1", connectionId: "c", createdAt: 1 },
    ]);
    await bookmarkStore.load();
    expect(bookmarkStore.getState()).toHaveLength(1);
    expect(bookmarkStore.getState()[0]?.name).toBe("A");
  });

  it("a corrupt document loads as empty and never throws", async () => {
    settingsGetMock.mockResolvedValue("{broken");
    await bookmarkStore.load();
    expect(bookmarkStore.getState()).toEqual([]);
  });

  it("a rejecting settings_get loads as empty", async () => {
    settingsGetMock.mockRejectedValue(new Error("no backend"));
    await bookmarkStore.load();
    expect(bookmarkStore.getState()).toEqual([]);
  });

  it("load is idempotent (a second call does not re-read)", async () => {
    settingsGetMock.mockResolvedValue([]);
    await bookmarkStore.load();
    await bookmarkStore.load();
    expect(settingsGetMock).toHaveBeenCalledTimes(1);
  });
});

describe("remove", () => {
  it("drops the entry and persists the remainder", async () => {
    const a = await bookmarkStore.save("A", "SELECT 1", "conn1");
    await bookmarkStore.save("B", "SELECT 2", "conn1");
    bookmarkStore.remove(a?.id ?? "");
    expect(bookmarkStore.getState().map((b) => b.name)).toEqual(["B"]);
    expect(settingsSetMock).toHaveBeenLastCalledWith("query.bookmarks", [
      expect.objectContaining({ name: "B" }),
    ]);
  });

  it("an unknown id is a no-op (no write)", async () => {
    await bookmarkStore.save("A", "SELECT 1", "conn1");
    settingsSetMock.mockClear();
    bookmarkStore.remove("does-not-exist");
    expect(bookmarkStore.getState()).toHaveLength(1);
    expect(settingsSetMock).not.toHaveBeenCalled();
  });
});

describe("subscriptions", () => {
  it("save and remove notify listeners", async () => {
    const seen: number[] = [];
    const unsub = bookmarkStore.subscribe(() => seen.push(bookmarkStore.getState().length));
    await bookmarkStore.save("A", "SELECT 1", "conn1");
    bookmarkStore.remove(bookmarkStore.getState()[0]?.id ?? "");
    unsub();
    expect(seen).toEqual([1, 0]);
  });
});