// @vitest-environment jsdom
/**
 * M6 Stage C contract (src/components/diagramLayout.ts):
 *
 * - elkPositions: layered ELK assigns finite, non-overlapping positions per
 *   table using the estimated card sizes; unknown edge endpoints are dropped
 *   without throwing; an empty graph lays out without error.
 * - serializePositions/parsePositions: drag payload round-trip, and corrupt
 *   blobs (non-JSON, non-object entries, non-finite coords) degrade to
 *   "ignore that position" instead of producing NaN nodes.
 */

import { describe, expect, it } from "vitest";
import type { DiagramGraph } from "../api";
import {
  cardHeight,
  elkPositions,
  parsePositions,
  serializePositions,
} from "./diagramLayout";

function table(id: string, cols: number): DiagramGraph["tables"][number] {
  return {
    id,
    schema: id.split(".")[0] ?? "dbo",
    name: id.split(".")[1] ?? id,
    columns: Array.from({ length: cols }, (_, i) => ({
      name: `c${i}`,
      type_tag: "int",
      nullable: true,
      is_pk: i === 0,
    })),
  };
}

function fixture(): DiagramGraph {
  return {
    tables: [table("dbo.customers", 3), table("dbo.orders", 4)],
    edges: [
      {
        id: "dbo.FK_orders",
        name: "FK_orders",
        from: "dbo.orders",
        to: "dbo.customers",
        from_cols: ["customer_id"],
        to_cols: ["id"],
        delete_action: "CASCADE",
        update_action: "",
      },
    ],
  };
}

describe("cardHeight", () => {
  it("grows with the column count and stays above the header", () => {
    const two = cardHeight(table("dbo.t", 2));
    const five = cardHeight(table("dbo.t", 5));
    expect(two).toBeLessThan(five);
    expect(two).toBeGreaterThan(30);
  });
});

describe("elkPositions", () => {
  it("assigns finite, non-overlapping positions", async () => {
    const pos = await elkPositions(fixture());
    expect(Object.keys(pos).sort()).toEqual(["dbo.customers", "dbo.orders"]);
    for (const p of Object.values(pos)) {
      expect(Number.isFinite(p.x)).toBe(true);
      expect(Number.isFinite(p.y)).toBe(true);
    }
    // Layered RIGHT with 40px node spacing: cards must not overlap.
    const [a, b] = Object.values(pos);
    const overlapX = Math.abs(a.x - b.x) < 300;
    const overlapY = Math.abs(a.y - b.y) < cardHeight(table("dbo.t", 3));
    expect(overlapX && overlapY).toBe(false);
  });

  it("drops edges with unknown endpoints without throwing", async () => {
    const g = fixture();
    g.edges.push({
      id: "dbo.orphan",
      name: "FK_orphan",
      from: "dbo.gone",
      to: "dbo.customers",
      from_cols: [],
      to_cols: [],
      delete_action: "",
      update_action: "",
    });
    const pos = await elkPositions(g);
    expect(Object.keys(pos)).toHaveLength(2);
  });

  it("lays out an empty graph", async () => {
    const pos = await elkPositions({ tables: [], edges: [] });
    expect(pos).toEqual({});
  });
});

describe("serializePositions / parsePositions", () => {
  it("round-trips a drag snapshot", () => {
    const serialized = serializePositions([
      { id: "a", position: { x: 12, y: 34 } },
      { id: "b", position: { x: -5, y: 0 } },
    ] as never);
    expect(parsePositions(JSON.stringify(serialized))).toEqual(serialized);
  });

  it("degrades corrupt blobs to empty", () => {
    expect(parsePositions(undefined)).toEqual({});
    expect(parsePositions("")).toEqual({});
    expect(parsePositions("not json")).toEqual({});
    expect(parsePositions('"a string"')).toEqual({});
    expect(parsePositions("[]")).toEqual({});
  });

  it("drops non-finite and malformed entries only", () => {
    const raw = JSON.stringify({
      good: { x: 1, y: 2 },
      nan: { x: null, y: 2 },
      str: "nope",
      half: { x: 1 },
    });
    expect(parsePositions(raw)).toEqual({ good: { x: 1, y: 2 } });
  });
});
