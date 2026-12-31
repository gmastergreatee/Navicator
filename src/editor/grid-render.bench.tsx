// @vitest-environment jsdom
/**
 * Perf pass §4 benchmark: renders a 50-row window through the memoized row
 * components. The "identical props" re-render simulates a scroll-only window
 * shift where every visible row keeps stable props — the memo must skip all
 * of them; the comparison shows the memo path beating a full re-render.
 * Run with: npx vitest bench src/editor/grid-render.bench.tsx
 * (Vitest 5 API: bench is a test-context fixture, run via .run()).
 */

import { render } from "@testing-library/react";
import { test } from "vitest";
import type { GridColumn } from "../api";
import { CrudRow } from "./CrudGrid";
import { ResultRow } from "./ResultGrid";

const N = 50;
const ROWS: unknown[][] = Array.from({ length: N }, (_, i) => [`v${i}`, i, 1.5]);

const COLS: GridColumn[] = ["a", "b", "c"].map((name) => ({
  name,
  type_tag: "int",
  nullable: true,
  identity: false,
  computed: false,
  default: null,
}));

// Stable identities: a per-render closure would defeat the row memo.
const onCtx = (): void => {};
const handlers = {
  onCellClick: () => {},
  onStartEdit: () => {},
  onApplyEdit: () => {},
  onSetDraft: () => {},
  onCommitDraft: () => {},
  onCancelDraft: () => {},
  onCommitNull: () => {},
  onRefocus: () => {},
};
const hints = {
  removeInsertHint: "remove insert",
  deleteRowHint: "delete row",
  setNull: "set NULL",
  nullValue: "NULL",
};

const resultRowProps = (row: unknown[], rowIndex: number) => ({
  rowIndex,
  row,
  colCount: 3,
  template: "80px 1fr 1fr 1fr",
  selectedCol: null,
  nullLabel: "NULL",
  onCtx,
});

const crudRowProps = (row: unknown[], i: number) => ({
  abs: i,
  rowIndex: i,
  top: i * 24,
  template: "80px 1fr 1fr 1fr",
  kind: "existing" as const,
  token: `0.${i}`,
  insertIndex: -1,
  row,
  edits: null,
  insertCells: null,
  selectedCol: null,
  draftText: null,
  meta: COLS,
  deleted: false,
  selectAll: false,
  hints,
  handlers,
});

test("mount 50 ResultRows", async ({ bench }) => {
  await bench("mount ResultRow x50", () => {
    render(<div>{ROWS.map((row, i) => <ResultRow key={i} {...resultRowProps(row, i)} />)}</div>).unmount();
  }).run();
});

test("mount 50 CrudRows", async ({ bench }) => {
  await bench("mount CrudRow x50", () => {
    render(<div>{ROWS.map((row, i) => <CrudRow key={i} {...crudRowProps(row, i)} />)}</div>).unmount();
  }).run();
});

test("memoized re-render vs full re-render (scroll-only shift)", async ({ bench }) => {
  const skip = bench("identical props (memo skip)", () => {
    const view = render(<div>{ROWS.map((row, i) => <ResultRow key={i} {...resultRowProps(row, i)} />)}</div>);
    view.rerender(<div>{ROWS.map((row, i) => <ResultRow key={i} {...resultRowProps(row, i)} />)}</div>);
    view.unmount();
  });
  const full = bench("changed rows (full re-render)", () => {
    const view = render(<div>{ROWS.map((row, i) => <ResultRow key={i} {...resultRowProps(row, i)} />)}</div>);
    view.rerender(
      <div>{ROWS.map((row, i) => <ResultRow key={i} {...resultRowProps([row[0], i + 1, row[2]], i)} />)}</div>,
    );
    view.unmount();
  });
  await bench.compare(skip, full);
});
