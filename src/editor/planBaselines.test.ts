// @vitest-environment jsdom
/**
 * Plan-baseline store + diff contract (src/editor/planBaselines.ts):
 *
 * - Storage: corrupted/unavailable entries degrade to [] and never throw;
 *   saves are newest-first and capped; deletes remove exactly one; per-
 *   connection lists stay independent.
 * - diffPlans: positional matching by operator name + occurrence (two
 *   same-named operators pair in order, not arbitrarily); strict growth of
 *   cost OR rows regresses; unreported metrics never regress; extra operators
 *   surface as added/removed and are never silently dropped; empty sides are
 *   handled; operator names containing "#" do not confuse key parsing.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlanNode } from "../api";
import {
  deleteBaseline,
  diffPlans,
  loadBaselines,
  resetBaselines,
  saveBaseline,
} from "./planBaselines";

function node(partial: Partial<PlanNode> & { operator: string }): PlanNode {
  return {
    logical_op: null,
    cost: null,
    rows: null,
    node_id: null,
    parallel: null,
    children: [],
    ...partial,
  };
}

beforeEach(() => {
  resetBaselines();
  localStorage.clear();
});

afterEach(() => {
  resetBaselines();
  localStorage.clear();
});

describe("baseline storage", () => {
  it("saves, loads and deletes per connection", () => {
    const saved = saveBaseline("c1", "before", [node({ operator: "A" })]);
    expect(saved).toHaveLength(1);
    expect(saved[0]!.name).toBe("before");
    expect(loadBaselines("c1")).toHaveLength(1);
    expect(loadBaselines("c2")).toHaveLength(0);
    const afterDelete = deleteBaseline("c1", saved[0]!.id);
    expect(afterDelete).toHaveLength(0);
    expect(loadBaselines("c1")).toHaveLength(0);
  });

  it("newest first and capped at 20", () => {
    for (let i = 0; i < 25; i++) saveBaseline("c1", `b${i}`, []);
    const list = loadBaselines("c1");
    expect(list).toHaveLength(20);
    expect(list[0]!.name).toBe("b24");
    expect(list[19]!.name).toBe("b5");
  });

  it("corrupted storage degrades to no baselines", () => {
    localStorage.setItem("nv.plan.baselines", "{nope");
    expect(loadBaselines("c1")).toHaveLength(0);
    localStorage.setItem(
      "nv.plan.baselines",
      JSON.stringify({ c1: [{ name: 42 }, "x", { name: "ok", nodes: [] }] }),
    );
    expect(loadBaselines("c1").map((b) => b.name)).toEqual(["ok"]);
  });

  it("trims the name and keeps a stable id per save", () => {
    const saved = saveBaseline("c1", "  spaced  ", []);
    expect(saved[0]!.name).toBe("spaced");
    expect(saved[0]!.id).not.toBe("");
  });
});

describe("diffPlans", () => {
  it("identical plans have no differences and no regressions", () => {
    const plan = [
      node({ operator: "Nested Loops", cost: 1, rows: 100 }),
      node({ operator: "Index Scan", cost: 0.5, rows: 100 }),
    ];
    const diff = diffPlans(plan, plan);
    expect(diff.matched).toHaveLength(2);
    expect(diff.matched.every((m) => !m.regressed)).toBe(true);
    expect(diff.added).toHaveLength(0);
    expect(diff.removed).toHaveLength(0);
    expect(diff.regressed).toBe(false);
  });

  it("flags a cost regression and a rows regression separately", () => {
    const base = [
      node({ operator: "A", cost: 1, rows: 10 }),
      node({ operator: "B", cost: 2, rows: 20 }),
    ];
    const cur = [
      node({ operator: "A", cost: 2, rows: 10 }), // cost up only
      node({ operator: "B", cost: 1, rows: 40 }), // rows up only
    ];
    const diff = diffPlans(base, cur);
    expect(diff.matched[0]).toMatchObject({ operator: "A", costDelta: 1, rowsDelta: 0, regressed: true });
    expect(diff.matched[1]).toMatchObject({ operator: "B", costDelta: -1, rowsDelta: 20, regressed: true });
    expect(diff.regressed).toBe(true);
  });

  it("improvements (negative deltas) never regress", () => {
    const diff = diffPlans(
      [node({ operator: "A", cost: 5, rows: 50 })],
      [node({ operator: "A", cost: 1, rows: 10 })],
    );
    expect(diff.matched[0]).toMatchObject({ costDelta: -4, rowsDelta: -40, regressed: false });
    expect(diff.regressed).toBe(false);
  });

  it("unreported metrics never regress", () => {
    const diff = diffPlans(
      [node({ operator: "A" })],
      [node({ operator: "A" })],
    );
    expect(diff.matched[0]).toMatchObject({ costDelta: null, rowsDelta: null, regressed: false });
  });

  it("positional matching pairs same-named operators in order", () => {
    const base = [
      node({ operator: "Scan", cost: 1, rows: 1 }),
      node({ operator: "Scan", cost: 9, rows: 9 }),
    ];
    const cur = [
      node({ operator: "Scan", cost: 1, rows: 1 }),
      node({ operator: "Scan", cost: 2, rows: 9 }),
    ];
    const diff = diffPlans(base, cur);
    expect(diff.matched).toHaveLength(2);
    expect(diff.matched[0]!.regressed).toBe(false);
    // Second scan: cost 9 → 2 is an improvement, rows unchanged.
    expect(diff.matched[1]!.costDelta).toBe(-7);
    expect(diff.matched[1]!.regressed).toBe(false);
  });

  it("extra operators surface as added/removed", () => {
    const diff = diffPlans(
      [node({ operator: "A" }), node({ operator: "Old" })],
      [node({ operator: "A" }), node({ operator: "New" })],
    );
    expect(diff.added).toEqual(["New"]);
    expect(diff.removed).toEqual(["Old"]);
  });

  it("empty sides produce the full opposite list", () => {
    expect(diffPlans([], [node({ operator: "A" })]).added).toEqual(["A"]);
    expect(diffPlans([node({ operator: "A" })], []).removed).toEqual(["A"]);
    expect(diffPlans([], [])).toEqual({ matched: [], removed: [], added: [], regressed: false });
  });

  it("operator names containing '#' do not confuse key parsing", () => {
    const diff = diffPlans(
      [node({ operator: "A#B", cost: 1 })],
      [node({ operator: "A#B", cost: 2 }), node({ operator: "A", cost: 1 })],
    );
    expect(diff.matched[0]).toMatchObject({ operator: "A#B", costDelta: 1, regressed: true });
    expect(diff.added).toEqual(["A"]);
  });

  it("counts flatten pre-order across nested children", () => {
    const base = [
      node({
        operator: "Root",
        cost: 10,
        children: [node({ operator: "Leaf", cost: 1 })],
      }),
    ];
    const cur = [
      node({
        operator: "Root",
        cost: 10,
        children: [node({ operator: "Leaf", cost: 3 })],
      }),
    ];
    const diff = diffPlans(base, cur);
    expect(diff.matched.map((m) => m.operator)).toEqual(["Root", "Leaf"]);
    expect(diff.matched[1]).toMatchObject({ costDelta: 2, regressed: true });
  });
});