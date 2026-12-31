// @vitest-environment jsdom
/**
 * Result grid contract (src/editor/ResultGrid.tsx): a loading note precedes
 * windowed rendering from queryPage; NULLs render ghosts; numeric-looking
 * strings right-align; objects/arrays render as compact JSON; later pages are
 * fetched on demand with in-flight de-duplication; unfetched windows render
 * EMPTY cells (never fake NULLs); evicted ids surface the error text; empty
 * result sets show a no-rows note; changing the result id resets and refetches.
 * Pure helpers: visibleRange clamps negatives/zero totals and applies
 * overscan; cellDisplay classifies null/number/boolean/string/structure.
 * Audit #92 adds the row-count footer contract (total, filter matches,
 * absent while loading/erroring).
 */

import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const queryPageMock = vi.hoisted(() => vi.fn());
vi.mock("../api", () => ({
  queryPage: (...a: unknown[]) => queryPageMock(...a),
  sortResult: vi.fn(async () => undefined),
  unsortResult: vi.fn(async () => undefined),
}));

const copyTextMock = vi.hoisted(() => vi.fn(async (_text: string) => true));
vi.mock("../util/clipboard", () => ({
  copyText: (text: string) => copyTextMock(text),
  readText: async () => null,
}));

import ResultGrid, {
  ResultRow,
  cellDisplay,
  visibleRange,
  GUTTER_WIDTH,
  HEADER_HEIGHT,
  OVERSCAN_ROWS,
  PAGE_SIZE,
  ROW_HEIGHT,
  resultRowRenders,
} from "./ResultGrid";
import type { ColumnMeta, ResultPage } from "../api";
import { en as t } from "../i18n/en";

const COLS: ColumnMeta[] = [
  { name: "id", type_tag: "Intn" },
  { name: "name", type_tag: "Nvarchar" },
];

function page(rows: unknown[][], totalRows = rows.length): ResultPage {
  return { columns: COLS, rows, offset: 0, limit: PAGE_SIZE, total_rows: totalRows };
}

/** Let pending promise chains + React effects settle. A single setTimeout(0)
 *  was flaky (audit #13): React 19 batching can need more than one drain. */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  }
};

beforeEach(() => {
  queryPageMock.mockReset();
  copyTextMock.mockClear();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe("visibleRange", () => {
  it("clamps negative scroll and zero totals to an empty/first window", () => {
    // Negative scrollTop clamps to row 0; overscan below zero is floored.
    expect(visibleRange(-100, 320, 50)).toEqual({ start: 0, end: 20 });
    expect(visibleRange(0, 320, 0)).toEqual({ start: 0, end: 0 });
  });

  it("applies overscan around the first visible row", () => {
    const r = visibleRange(100 * ROW_HEIGHT, 240, 100000);
    expect(r.start).toBe(100 - OVERSCAN_ROWS);
    expect(r.end).toBe(100 + Math.ceil(240 / ROW_HEIGHT) + OVERSCAN_ROWS);
  });

  it("never exceeds totalRows at the end of the data", () => {
    const r = visibleRange(99995 * ROW_HEIGHT, 240, 100000);
    expect(r.end).toBe(100000);
    expect(r.start).toBeLessThan(100000);
  });

  it("always renders at least one row for a tiny viewport", () => {
    const r = visibleRange(0, 5, 3);
    expect(r.end - r.start).toBeGreaterThanOrEqual(1);
  });
});

describe("cellDisplay", () => {
  it("marks null and undefined as NULL ghosts", () => {
    expect(cellDisplay(null)).toEqual({ text: "", isNull: true, numeric: false });
    expect(cellDisplay(undefined)).toEqual({ text: "", isNull: true, numeric: false });
  });

  it("right-aligns numbers and numeric strings at full precision", () => {
    expect(cellDisplay(42)).toEqual({ text: "42", isNull: false, numeric: true });
    expect(cellDisplay(-3.5).numeric).toBe(true);
    expect(cellDisplay("1e5").numeric).toBe(true);
    expect(cellDisplay("007").numeric).toBe(true);
    // Full-precision strings from the backend stay verbatim.
    expect(cellDisplay("12345678901234567890.12345")).toEqual({
      text: "12345678901234567890.12345",
      isNull: false,
      numeric: true,
    });
  });

  it("rejects near-miss strings", () => {
    for (const s of ["abc", "1a", "", " 42", "42 ", "--3", "+3", "1.2.3"]) {
      expect(cellDisplay(s).numeric, JSON.stringify(s)).toBe(false);
    }
  });

  it("renders booleans and structures as text/compact JSON", () => {
    expect(cellDisplay(true)).toEqual({ text: "true", isNull: false, numeric: false });
    expect(cellDisplay(false).text).toBe("false");
    expect(cellDisplay({ a: 1 }).text).toBe('{"a":1}');
    expect(cellDisplay([1, "x"]).text).toBe('[1,"x"]');
  });
});

describe("ResultGrid rendering", () => {
  it("shows a loading note, then the header and windowed rows", async () => {
    queryPageMock.mockResolvedValue(page([[1, "a"], [2, null]]));
    const view = render(<ResultGrid resultId="r1" />);
    expect(view.container.textContent).toContain(t.editor.loadingResults);

    await waitFor(() => expect(queryPageMock).toHaveBeenCalledWith("r1", 0, PAGE_SIZE));
    await waitFor(() =>
      expect(view.container.querySelectorAll(".nv-grid-row").length).toBeGreaterThanOrEqual(2),
    );

    const ths = view.container.querySelectorAll(".nv-grid-th");
    // Fix #37: the first header cell is the row-number gutter.
    expect(ths).toHaveLength(3);
    expect(ths[0].className).toContain("nv-grid-th-gutter");
    expect(ths[1].textContent).toBe("id");
    expect(ths[2].getAttribute("title")).toBe("name (Nvarchar)");

    const rows = view.container.querySelectorAll(".nv-grid-row");
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows[0].textContent).toContain("1");
    expect(rows[0].textContent).toContain("a");
  });

  it("data headers are columnheaders that publish aria-sort (audit #67)", async () => {
    queryPageMock.mockResolvedValue(page([[1, "a"]]));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() =>
      expect(view.container.querySelectorAll(".nv-grid-row").length).toBeGreaterThanOrEqual(1),
    );

    const ths = [...view.container.querySelectorAll<HTMLElement>(".nv-grid-th")];
    expect(ths.every((th) => th.getAttribute("role") === "columnheader")).toBe(true);
    // Unsorted columns announce aria-sort="none".
    expect(ths[1].getAttribute("aria-sort")).toBe("none");
    expect(ths[2].getAttribute("aria-sort")).toBe("none");

    const sortBtn = ths[1].querySelector<HTMLButtonElement>("button")!;
    fireEvent.click(sortBtn); // unsorted -> asc
    await waitFor(() => expect(ths[1].getAttribute("aria-sort")).toBe("ascending"));
    fireEvent.click(sortBtn); // asc -> desc
    await waitFor(() => expect(ths[1].getAttribute("aria-sort")).toBe("descending"));
    fireEvent.click(sortBtn); // desc -> unsorted
    await waitFor(() => expect(ths[1].getAttribute("aria-sort")).toBe("none"));
  });

  it("renders NULL ghosts and right-aligns numeric strings", async () => {
    queryPageMock.mockResolvedValue(page([[42, null], ["7", "text"]]));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row").length).toBeGreaterThanOrEqual(2));

    const nulls = view.container.querySelectorAll(".nv-null");
    expect(nulls).toHaveLength(1);
    expect(nulls[0].textContent).toBe(t.editor.nullValue);

    const tds = [...view.container.querySelectorAll(".nv-grid-td")];
    // Each row starts with the fix #37 gutter cell, then its data cells:
    // [gutter, 42, null, gutter, "7", "text"].
    expect(tds[0].className).toContain("nv-grid-gutter");
    expect(tds[0].textContent).toBe("1");
    // Row 0: numeric id right-aligned, NULL cell not marked num.
    expect(tds[1].className).toContain("num");
    expect(tds[2].className).not.toContain("num");
    // Row 1: "7" is a numeric string → right-aligned; "text" is not.
    expect(tds[4].className).toContain("num");
    expect(tds[5].className).not.toContain("num");
    expect(tds[5].textContent).toBe("text");
  });

  it("surfaces the error text for evicted or unknown result ids", async () => {
    queryPageMock.mockRejectedValue(new Error("result not found (evicted)"));
    const view = render(<ResultGrid resultId="gone" />);
    await waitFor(() => expect(view.container.querySelector(".nv-grid-error")).not.toBeNull());
    expect(view.container.textContent).toContain("result not found (evicted)");
  });

  it("audit #121: load error offers a Retry that refetches and recovers", async () => {
    queryPageMock
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue(page([[1, "a"]]));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelector(".nv-grid-error")).not.toBeNull());
    const btn = [...view.container.querySelectorAll<HTMLButtonElement>(".nv-grid-error button")]
      .find((b) => b.textContent === t.grid.retry);
    expect(btn).toBeTruthy();
    fireEvent.click(btn!);
    await waitFor(() =>
      expect(view.container.querySelectorAll(".nv-grid-row").length).toBeGreaterThanOrEqual(1),
    );
    expect(view.container.querySelector(".nv-grid-error")).toBeNull();
    // Two attempts: the failed one plus the retry's refetch of page 0.
    expect(queryPageMock).toHaveBeenCalledTimes(2);
    expect(queryPageMock).toHaveBeenLastCalledWith("r1", 0, PAGE_SIZE);
  });

  it("audit #121: a retry that fails again re-surfaces the error", async () => {
    queryPageMock.mockRejectedValue(new Error("still down"));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelector(".nv-grid-error")).not.toBeNull());
    fireEvent.click(view.container.querySelector(".nv-grid-error button")!);
    await waitFor(() => expect(queryPageMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(view.container.querySelector(".nv-grid-error")).not.toBeNull());
    expect(view.container.textContent).toContain("still down");
  });

  it("shows a no-rows note for empty result sets", async () => {
    queryPageMock.mockResolvedValue(page([], 0));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelector(".nv-grid-header")).not.toBeNull());
    expect(view.container.textContent).toContain(t.editor.noRows);
    expect(view.container.querySelectorAll(".nv-grid-row")).toHaveLength(0);
  });

  it("does not page an empty result set on scroll", async () => {
    queryPageMock.mockResolvedValue(page([], 0));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelector(".nv-grid-header")).not.toBeNull());

    const scroller = view.container.querySelector(".nv-result-grid") as HTMLDivElement;
    scroller.scrollTop = 500 * ROW_HEIGHT;
    fireEvent.scroll(scroller);
    await flush();
    // totalRows === 0 short-circuits the fetch path: only the initial page.
    expect(queryPageMock).toHaveBeenCalledTimes(1);
    expect(queryPageMock).toHaveBeenCalledWith("r1", 0, PAGE_SIZE);
  });

  it("resets and refetches when the result id changes", async () => {
    queryPageMock.mockResolvedValue(page([[1, "a"]]));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(queryPageMock).toHaveBeenCalledWith("r1", 0, PAGE_SIZE));
    await waitFor(() =>
      expect(view.container.querySelectorAll(".nv-grid-row").length).toBeGreaterThanOrEqual(1),
    );

    queryPageMock.mockClear();
    view.rerender(<ResultGrid resultId="r2" />);
    await waitFor(() => expect(queryPageMock).toHaveBeenCalledWith("r2", 0, PAGE_SIZE));
  });
});

describe("ResultGrid paging", () => {
  it("fetches later pages on scroll and de-duplicates in-flight windows", async () => {
    queryPageMock.mockResolvedValue(page([[1, "a"]], 100000));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelector(".nv-grid-header")).not.toBeNull());

    const scroller = view.container.querySelector(".nv-result-grid") as HTMLDivElement;
    // jsdom clientHeight is 0 → viewport falls back to one row. Row 500 lives
    // in the page window at offset PAGE_SIZE.
    scroller.scrollTop = 500 * ROW_HEIGHT;
    fireEvent.scroll(scroller);
    fireEvent.scroll(scroller); // same tick → the pending window must not refetch

    await waitFor(() =>
      expect(queryPageMock).toHaveBeenCalledWith("r1", PAGE_SIZE, PAGE_SIZE),
    );
    const laterCalls = queryPageMock.mock.calls.filter((c) => c[1] === PAGE_SIZE);
    expect(laterCalls).toHaveLength(1);
  });

  it("renders unfetched windows as empty cells, never fake NULLs", async () => {
    // Definite assignment: TS control-flow does not widen closures' writes.
    let resolveSecond!: (p: ResultPage) => void;
    queryPageMock.mockImplementation((_id: string, off: number) => {
      if (off === 0) return Promise.resolve(page([[1, "a"]], 1000));
      return new Promise<ResultPage>((res) => {
        resolveSecond = res;
      });
    });
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelector(".nv-grid-header")).not.toBeNull());

    const scroller = view.container.querySelector(".nv-result-grid") as HTMLDivElement;
    scroller.scrollTop = 600 * ROW_HEIGHT; // rows in the pending page-500 window
    fireEvent.scroll(scroller);
    // Perf pass: scroll state is coalesced into the next animation frame, so
    // wait for the scroll-driven fetch (proof the coalesced handler ran) and
    // for the rendered window to move past page 0 before asserting.
    await waitFor(() =>
      expect(queryPageMock).toHaveBeenCalledWith("r1", PAGE_SIZE, PAGE_SIZE),
    );
    await waitFor(() => {
      const rows = [...view.container.querySelectorAll(".nv-grid-row")];
      const minIdx = Math.min(...rows.map((r) => Number(r.getAttribute("aria-rowindex"))));
      expect(minIdx).toBeGreaterThan(PAGE_SIZE + 1);
    });

    // Rows are windowed but their data has not arrived: empty cells only
    // (the gutter still shows the row number).
    expect(view.container.querySelectorAll(".nv-null")).toHaveLength(0);
    const tds = [...view.container.querySelectorAll(".nv-grid-td")].filter(
      (td) => !td.className.includes("nv-grid-gutter"),
    );
    expect(tds.length).toBeGreaterThan(0);
    for (const td of tds) expect(td.textContent).toBe("");

    // Resolving the window fills real values in.
    const full = Array.from({ length: PAGE_SIZE }, (_, i) => [PAGE_SIZE + i, `row${PAGE_SIZE + i}`]);
    resolveSecond(page(full, 1000));
    await waitFor(() => expect(view.container.textContent).toContain("row600"));
    expect(view.container.querySelectorAll(".nv-null")).toHaveLength(0);
  });
});

// --- I-1: column resize handles + persisted widths ------------------------------

/** Width persistence scope for the (id, name) column layout fixture. */
const WIDTH_KEY = "nv.grid.colWidths.res:id\u0001name";

/** Drag a handle by `dx` px from an arbitrary anchor (jsdom measures 0). */
function dragHandle(handle: HTMLElement, dx: number): void {
  fireEvent.pointerDown(handle, { clientX: 100, pointerId: 1 });
  fireEvent.pointerMove(handle, { clientX: 100 + dx, pointerId: 1 });
  fireEvent.pointerUp(handle, { clientX: 100 + dx, pointerId: 1 });
}

describe("column resize handles (I-1)", () => {
  // These five race full-suite CPU contention (style commits + the
  // localStorage width effects); their 10s waitFor budgets need per-test
  // timeouts above vitest's 5s default.
  it("renders one resize handle per header cell", async () => {
    queryPageMock.mockResolvedValue(page([[1, "a"]]));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelector(".nv-grid-header")).not.toBeNull());
    expect(view.container.querySelectorAll(".nv-col-resizer")).toHaveLength(2);
  }, 20000);

  it("dragging a handle fixes that column's width and persists it", async () => {
    queryPageMock.mockResolvedValue(page([[1, "a"]]));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelector(".nv-grid-header")).not.toBeNull());
    const header = view.container.querySelector(".nv-grid-header") as HTMLElement;
    dragHandle(view.container.querySelectorAll(".nv-col-resizer")[0] as HTMLElement, 60);
    await waitFor(() => expect(header.style.gridTemplateColumns).toContain("60px"), { timeout: 10000 });
    expect(JSON.parse(localStorage.getItem(WIDTH_KEY) ?? "{}")).toEqual({ 0: 60 });
  }, 20000);

  it("double-click resets the column to the fluid default", async () => {
    queryPageMock.mockResolvedValue(page([[1, "a"]]));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelector(".nv-grid-header")).not.toBeNull());
    const header = view.container.querySelector(".nv-grid-header") as HTMLElement;
    const handle = view.container.querySelectorAll(".nv-col-resizer")[1] as HTMLElement;
    dragHandle(handle, 50);
    // Generous timeouts: under full-suite parallel load, React style
    // application can outrun the default 1s waitFor (audit #14 follow-up).
    await waitFor(() => expect(header.style.gridTemplateColumns).toContain("50px"), { timeout: 10000 });
    fireEvent.doubleClick(handle);
    await waitFor(() => expect(header.style.gridTemplateColumns).not.toContain("50px"), { timeout: 10000 });
    expect(JSON.parse(localStorage.getItem(WIDTH_KEY) ?? "{}")).toEqual({});
  }, 20000);

  it("a rerun with the same columns inherits persisted widths", async () => {
    queryPageMock.mockResolvedValue(page([[1, "a"]]));
    const first = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(first.container.querySelector(".nv-grid-header")).not.toBeNull());
    dragHandle(first.container.querySelectorAll(".nv-col-resizer")[0] as HTMLElement, 80);
    await waitFor(
      () =>
        expect((first.container.querySelector(".nv-grid-header") as HTMLElement).style.gridTemplateColumns).toContain(
          "80px",
        ),
      { timeout: 10000 },
    );
    cleanup();
    const second = render(<ResultGrid resultId="r2" />);
    await waitFor(() => expect(second.container.querySelector(".nv-grid-header")).not.toBeNull());
    // Widths load from storage in an effect after first paint — poll for them.
    await waitFor(
      () =>
        expect((second.container.querySelector(".nv-grid-header") as HTMLElement).style.gridTemplateColumns).toContain(
          "80px",
        ),
      { timeout: 10000 },
    );
  }, 20000);

  it("corrupted persisted widths degrade to fluid defaults", async () => {
    localStorage.setItem(WIDTH_KEY, "[not-an-object]");
    queryPageMock.mockResolvedValue(page([[1, "a"]]));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelector(".nv-grid-header")).not.toBeNull());
    expect((view.container.querySelector(".nv-grid-header") as HTMLElement).style.gridTemplateColumns).toBe(
      `${GUTTER_WIDTH}px minmax(120px, 1fr) minmax(120px, 1fr)`,
    );
  }, 20000);
});
// --- I-3: row context menu (copy as SQL / CSV) ---------------------------------

describe("row context menu (I-3)", () => {
  async function loadedView(): Promise<ReturnType<typeof render>> {
    queryPageMock.mockResolvedValue(page([[1, "O'Brien"], [2, "x,y"]]));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row").length).toBe(2));
    return view;
  }

  it("right-click opens a menu with the copy actions", async () => {
    const view = await loadedView();
    fireEvent.contextMenu(view.container.querySelectorAll(".nv-grid-row")[0], {
      clientX: 30,
      clientY: 40,
    });
    const menu = view.container.querySelector(".nv-ctx-menu");
    expect(menu).not.toBeNull();
    const labels = [...view.container.querySelectorAll(".nv-ctx-item")].map((b) => b.textContent);
    // Fix #20 adds "Copy all rows" ahead of the per-row actions.
    expect(labels).toEqual([t.editor.copyAllRows, t.editor.copyRowSql, t.editor.copyRowCsv]);
    expect((menu as HTMLElement).style.left).toBe("30px");
  });

  it("copy as SQL puts a literal SELECT of the row on the clipboard", async () => {
    const view = await loadedView();
    fireEvent.contextMenu(view.container.querySelectorAll(".nv-grid-row")[0]);
    fireEvent.click(view.container.querySelectorAll(".nv-ctx-item")[1]);
    expect(copyTextMock).toHaveBeenCalledWith(
      "SELECT 1 AS [id], N'O''Brien' AS [name]",
    );
    expect(view.container.querySelector(".nv-ctx-menu")).toBeNull();
  });

  it("copy as CSV puts an RFC4180 line of the row on the clipboard", async () => {
    const view = await loadedView();
    const rows = view.container.querySelectorAll(".nv-grid-row");
    fireEvent.contextMenu(rows[1]); // second row: [2, "x,y"]
    fireEvent.click(view.container.querySelectorAll(".nv-ctx-item")[2]);
    expect(copyTextMock).toHaveBeenCalledWith('2,"x,y"');
    expect(view.container.querySelector(".nv-ctx-menu")).toBeNull();
  });

  it("fix #20: copy all rows concatenates every row as CSV", async () => {
    const view = await loadedView();
    fireEvent.contextMenu(view.container.querySelectorAll(".nv-grid-row")[0]);
    fireEvent.click(view.container.querySelectorAll(".nv-ctx-item")[0]);
    await waitFor(() =>
      // Audit #57: the header row leads the copy (Export-dialog parity).
      expect(copyTextMock).toHaveBeenCalledWith(`id,name\n1,O'Brien\n2,"x,y"`),
    );
    expect(view.container.querySelector(".nv-ctx-menu")).toBeNull();
  });

  it("audit #120: a successful copy-all flashes Copied in the footer", async () => {
    const view = await loadedView();
    fireEvent.contextMenu(view.container.querySelectorAll(".nv-grid-row")[0]);
    fireEvent.click(view.container.querySelectorAll(".nv-ctx-item")[0]);
    await waitFor(() =>
      expect(view.container.querySelector(".nv-grid-footer")?.textContent).toBe(t.status.copied),
    );
  });

  it("audit #120: a failed copy leaves the footer on the row count", async () => {
    copyTextMock.mockResolvedValueOnce(false);
    const view = await loadedView();
    fireEvent.contextMenu(view.container.querySelectorAll(".nv-grid-row")[0]);
    fireEvent.click(view.container.querySelectorAll(".nv-ctx-item")[0]);
    await waitFor(() => expect(copyTextMock).toHaveBeenCalled());
    await flush();
    expect(view.container.querySelector(".nv-grid-footer")?.textContent).toBe(
      t.editor.rowCount(2),
    );
    expect(view.container.querySelector(".nv-grid-footer")?.textContent).not.toBe(t.status.copied);
  });

  it("audit #120: repeated successful copies keep re-flashing the footer", async () => {
    const view = await loadedView();
    for (let i = 0; i < 2; i++) {
      fireEvent.contextMenu(view.container.querySelectorAll(".nv-grid-row")[0]);
      fireEvent.click(view.container.querySelectorAll(".nv-ctx-item")[0]);
    }
    await waitFor(() => expect(copyTextMock).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(view.container.querySelector(".nv-grid-footer")?.textContent).toBe(t.status.copied),
    );
  });

  it("audit #57: header names with commas/quotes are RFC4180-escaped", async () => {
    queryPageMock.mockResolvedValue({
      columns: [{ name: "a,b", type_tag: "Intn" }, { name: 'q"x', type_tag: "Intn" }],
      rows: [[1, 2]],
      offset: 0,
      limit: PAGE_SIZE,
      total_rows: 1,
    });
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row")).toHaveLength(1));
    fireEvent.contextMenu(view.container.querySelector(".nv-grid-row") as HTMLElement);
    fireEvent.click(view.container.querySelectorAll(".nv-ctx-item")[0]);
    await waitFor(() =>
      expect(copyTextMock).toHaveBeenCalledWith('"a,b","q""x"\n1,2'),
    );
  });

  it("audit #57: NULL cells stay empty fields under the header row", async () => {
    queryPageMock.mockResolvedValue(page([[null, "x"], [2, null]]));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row")).toHaveLength(2));
    fireEvent.contextMenu(view.container.querySelector(".nv-grid-row") as HTMLElement);
    fireEvent.click(view.container.querySelectorAll(".nv-ctx-item")[0]);
    await waitFor(() =>
      expect(copyTextMock).toHaveBeenCalledWith('id,name\n,x\n2,'),
    );
  });

  it("fix #19: Escape closes the menu from anywhere", async () => {
    const view = await loadedView();
    fireEvent.contextMenu(view.container.querySelectorAll(".nv-grid-row")[0]);
    expect(view.container.querySelector(".nv-ctx-menu")).not.toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(view.container.querySelector(".nv-ctx-menu")).toBeNull();
  });

  it("backdrop click dismisses without copying", async () => {
    const view = await loadedView();
    fireEvent.contextMenu(view.container.querySelectorAll(".nv-grid-row")[0]);
    fireEvent.click(view.container.querySelector(".nv-ctx-backdrop") as HTMLElement);
    expect(view.container.querySelector(".nv-ctx-menu")).toBeNull();
    expect(copyTextMock).not.toHaveBeenCalled();
  });

  it("the menu resets when the result id changes", async () => {
    queryPageMock.mockResolvedValue(page([[1, "a"]]));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row").length).toBe(1));
    fireEvent.contextMenu(view.container.querySelectorAll(".nv-grid-row")[0]);
    expect(view.container.querySelector(".nv-ctx-menu")).not.toBeNull();
    queryPageMock.mockResolvedValue(page([[9, "b"]]));
    view.rerender(<ResultGrid resultId="r2" />);
    expect(view.container.querySelector(".nv-ctx-menu")).toBeNull();
  });
});

// --- #23: row filter overlay / #38: keyboard cell selection ------------------

describe("fix #23: row filter overlay", () => {
  it("nv-grid-filter opens the overlay and filters rows in memory", async () => {
    queryPageMock.mockResolvedValue(page([[1, "alpha"], [2, "beta"], [3, "gamma"]], 3));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row").length).toBe(3));

    act(() => window.dispatchEvent(new CustomEvent("nv-grid-filter")));
    const input = view.container.querySelector(".nv-grid-filter-input") as HTMLInputElement;
    expect(input).toBeTruthy();

    fireEvent.change(input, { target: { value: "BET" } });
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row").length).toBe(1));
    expect(view.container.textContent).toContain("beta");
    expect(view.container.textContent).not.toContain("alpha");
  });

  it("shows the no-match note when nothing matches", async () => {
    queryPageMock.mockResolvedValue(page([[1, "alpha"]], 1));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row").length).toBe(1));

    act(() => window.dispatchEvent(new CustomEvent("nv-grid-filter")));
    fireEvent.change(view.container.querySelector(".nv-grid-filter-input") as HTMLInputElement, {
      target: { value: "zzz" },
    });
    await waitFor(() => expect(view.container.textContent).toContain(t.editor.noFilterMatches));
    expect(view.container.querySelectorAll(".nv-grid-row")).toHaveLength(0);
  });

  it("Escape clears the filter first; a second Escape closes the bar (audit #141)", async () => {
    queryPageMock.mockResolvedValue(page([[1, "alpha"], [2, "beta"]], 2));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row").length).toBe(2));

    act(() => window.dispatchEvent(new CustomEvent("nv-grid-filter")));
    const input = view.container.querySelector(".nv-grid-filter-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "alp" } });
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row").length).toBe(1));
    // First Escape: the filter clears, every row comes back, bar stays open.
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row").length).toBe(2));
    expect(view.container.querySelector(".nv-grid-filter-bar")).not.toBeNull();
    // Second Escape (filter already empty): the old close behavior.
    fireEvent.keyDown(input, { key: "Escape" });
    expect(view.container.querySelector(".nv-grid-filter-bar")).toBeNull();
  });

  it("Escape on an empty filter closes the bar immediately (audit #141)", async () => {
    queryPageMock.mockResolvedValue(page([[1, "alpha"]], 1));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row").length).toBe(1));

    act(() => window.dispatchEvent(new CustomEvent("nv-grid-filter")));
    const input = view.container.querySelector(".nv-grid-filter-input") as HTMLInputElement;
    fireEvent.keyDown(input, { key: "Escape" });
    expect(view.container.querySelector(".nv-grid-filter-bar")).toBeNull();
  });
});

describe("audit #98: row/gridcell ARIA structure", () => {
  it("rows are role=row with 1-based aria-rowindex past the header row", async () => {
    queryPageMock.mockResolvedValue(page([[1, "a"], [2, "b"]]));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row").length).toBe(2));

    const grid = view.container.querySelector('[role="grid"]') as HTMLElement;
    expect(grid.getAttribute("aria-rowcount")).toBe("2");
    const header = view.container.querySelector(".nv-grid-header") as HTMLElement;
    expect(header.getAttribute("role")).toBe("row");
    expect(header.getAttribute("aria-rowindex")).toBe("1");
    const rows = [...view.container.querySelectorAll<HTMLElement>(".nv-grid-row")];
    for (const r of rows) expect(r.getAttribute("role")).toBe("row");
    expect(rows.map((r) => r.getAttribute("aria-rowindex"))).toEqual(["2", "3"]);
  });

  it("data cells are gridcells and the row-number gutter is a rowheader", async () => {
    queryPageMock.mockResolvedValue(page([[1, "a"], [2, "b"]]));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row").length).toBe(2));

    const firstRow = view.container.querySelector(".nv-grid-row") as HTMLElement;
    const tds = [...firstRow.querySelectorAll<HTMLElement>(".nv-grid-td")];
    expect(tds[0].getAttribute("role")).toBe("rowheader"); // gutter
    for (const td of tds.slice(1)) expect(td.getAttribute("role")).toBe("gridcell");
  });

  it("aria-rowcount tracks the filtered match count while filtering", async () => {
    queryPageMock.mockResolvedValue(page([[1, "alpha"], [2, "beta"], [3, "gamma"]], 3));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row").length).toBe(3));

    act(() => window.dispatchEvent(new CustomEvent("nv-grid-filter")));
    fireEvent.change(view.container.querySelector(".nv-grid-filter-input") as HTMLInputElement, {
      target: { value: "BET" },
    });
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row").length).toBe(1));
    const grid = view.container.querySelector('[role="grid"]') as HTMLElement;
    expect(grid.getAttribute("aria-rowcount")).toBe("1");
  });

  it("aria-rowcount is the server total, not the rendered window", async () => {
    queryPageMock.mockResolvedValue(page([[1, "a"], [2, "b"]], 100));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() =>
      expect(view.container.querySelectorAll(".nv-grid-row").length).toBeGreaterThanOrEqual(2),
    );
    const grid = view.container.querySelector('[role="grid"]') as HTMLElement;
    expect(grid.getAttribute("aria-rowcount")).toBe("100");
  });
});

describe("fix #38: keyboard cell selection", () => {
  it("arrow keys move the selection and highlight the cell", async () => {
    queryPageMock.mockResolvedValue(page([[1, "a"], [2, "b"], [3, "c"]]));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row").length).toBe(3));
    const grid = view.container.querySelector(".nv-result-grid") as HTMLDivElement;

    // No selection yet: ArrowDown starts at row 0 and moves to row 1.
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    expect(view.container.querySelectorAll(".nv-grid-cell-sel")).toHaveLength(1);
    // ArrowRight moves to the second column of row 1.
    fireEvent.keyDown(grid, { key: "ArrowRight" });
    const sel = view.container.querySelector(".nv-grid-cell-sel") as HTMLElement;
    expect(sel.textContent).toBe("b");
    // ArrowUp/ArrowLeft walk back to row 0, column 0.
    fireEvent.keyDown(grid, { key: "ArrowUp" });
    fireEvent.keyDown(grid, { key: "ArrowLeft" });
    expect((view.container.querySelector(".nv-grid-cell-sel") as HTMLElement).textContent).toBe("1");
  });

  it("Ctrl+C copies the selected row as CSV", async () => {
    queryPageMock.mockResolvedValue(page([[1, "a"], [2, "b"]]));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row").length).toBe(2));
    const grid = view.container.querySelector(".nv-result-grid") as HTMLDivElement;

    fireEvent.keyDown(grid, { key: "ArrowUp" }); // select row 0
    fireEvent.keyDown(grid, { key: "c", ctrlKey: true });
    expect(copyTextMock).toHaveBeenCalledWith("1,a");
  });
});

describe("audit #56: PageUp/PageDown/Ctrl+Home navigation", () => {
  /** The single highlighted cell's text (selection is always one cell). */
  function selText(view: ReturnType<typeof render>): string {
    return (view.container.querySelector(".nv-grid-cell-sel") as HTMLElement).textContent;
  }

  it("PageDown/PageUp jump a full viewport of rows (13 at the 320px fallback)", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => [i, `r${i}`]);
    queryPageMock.mockResolvedValue(page(rows, 100));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() =>
      expect(view.container.querySelectorAll(".nv-grid-row").length).toBeGreaterThanOrEqual(2),
    );
    const grid = view.container.querySelector(".nv-result-grid") as HTMLDivElement;

    fireEvent.keyDown(grid, { key: "ArrowDown" }); // row 1
    fireEvent.keyDown(grid, { key: "PageDown" }); // +13 → row 14
    expect(selText(view)).toBe("14");
    fireEvent.keyDown(grid, { key: "PageUp" }); // -13 → row 1
    expect(selText(view)).toBe("1");
  });

  it("Ctrl+Home (and meta+Home) jumps to the first cell", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => [i, `r${i}`]);
    queryPageMock.mockResolvedValue(page(rows, 100));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() =>
      expect(view.container.querySelectorAll(".nv-grid-row").length).toBeGreaterThanOrEqual(2),
    );
    const grid = view.container.querySelector(".nv-result-grid") as HTMLDivElement;

    fireEvent.keyDown(grid, { key: "PageDown" }); // row 13
    fireEvent.keyDown(grid, { key: "Home", ctrlKey: true });
    expect(selText(view)).toBe("0");
    fireEvent.keyDown(grid, { key: "PageDown" }); // row 13 again
    fireEvent.keyDown(grid, { key: "Home", metaKey: true }); // mac variant
    expect(selText(view)).toBe("0");
  });

  it("jumps clamp at the first and last rows", async () => {
    queryPageMock.mockResolvedValue(page([[0, "a"], [1, "b"], [2, "c"]], 3));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row")).toHaveLength(3));
    const grid = view.container.querySelector(".nv-result-grid") as HTMLDivElement;

    fireEvent.keyDown(grid, { key: "ArrowDown" }); // row 1
    fireEvent.keyDown(grid, { key: "PageDown" }); // clamps to last row (2)
    expect(selText(view)).toBe("2");
    fireEvent.keyDown(grid, { key: "PageUp" }); // back to row 0
    expect(selText(view)).toBe("0");
    fireEvent.keyDown(grid, { key: "PageUp" }); // stays at row 0, no crash
    expect(selText(view)).toBe("0");
  });

  it("a far PageDown fetches the page containing the jump target", async () => {
    const rows = Array.from({ length: 1000 }, (_, i) => [i, `r${i}`]);
    // Offset-correct pages: currentRow indexes rows[rowIndex - offset].
    queryPageMock.mockImplementation(async (_id: string, offset: number) =>
      page(rows.slice(offset, offset + PAGE_SIZE), 1000),
    );
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() =>
      expect(view.container.querySelectorAll(".nv-grid-row").length).toBeGreaterThanOrEqual(2),
    );
    const grid = view.container.querySelector(".nv-result-grid") as HTMLDivElement;

    // 39 PageDowns from row 0 land on row 507 — inside page offset 500.
    for (let i = 0; i < 39; i++) fireEvent.keyDown(grid, { key: "PageDown" });
    await waitFor(() =>
      expect(view.container.querySelector(".nv-grid-cell-sel")?.textContent).toBe("507"),
    );
    expect(queryPageMock).toHaveBeenCalledWith("r1", 500, PAGE_SIZE);
  });

  it("an empty result set ignores the page keys", async () => {
    queryPageMock.mockResolvedValue(page([], 0));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelector(".nv-grid-note")).not.toBeNull());
    const grid = view.container.querySelector(".nv-result-grid") as HTMLDivElement;

    fireEvent.keyDown(grid, { key: "PageDown" });
    fireEvent.keyDown(grid, { key: "Home", ctrlKey: true });
    expect(view.container.querySelectorAll(".nv-grid-cell-sel")).toHaveLength(0);
  });
});

describe("perf pass: lerped jump animation (docs/post-v1/performance.md §4)", () => {
  afterEach(() => {
    delete document.documentElement.dataset.motion;
  });

  /** Render a 100-row grid and wait until the first window is on screen. */
  async function renderHundred(): Promise<HTMLDivElement> {
    const rows = Array.from({ length: 100 }, (_, i) => [i, `r${i}`]);
    queryPageMock.mockResolvedValue(page(rows, 100));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() =>
      expect(view.container.querySelectorAll(".nv-grid-row").length).toBeGreaterThanOrEqual(2),
    );
    return view.container.querySelector(".nv-result-grid") as HTMLDivElement;
  }

  /** PageDown-from-row-0 target (jsdom clientHeight is 0). */
  const pageDownTarget = (grid: HTMLDivElement): number =>
    HEADER_HEIGHT + 14 * ROW_HEIGHT - grid.clientHeight;

  it("PageDown lerps through intermediate positions when motion is on", async () => {
    document.documentElement.dataset.motion = "normal";
    const grid = await renderHundred();
    const target = pageDownTarget(grid);

    fireEvent.keyDown(grid, { key: "PageDown" });
    // Poll for an intermediate frame: strictly between start and target.
    let mid = -1;
    const deadline = Date.now() + 600;
    while (Date.now() < deadline && mid < 0) {
      await new Promise((r) => setTimeout(r, 8));
      if (grid.scrollTop > 0 && grid.scrollTop < target) mid = grid.scrollTop;
    }
    expect(mid).toBeGreaterThan(0);
    await waitFor(() => expect(grid.scrollTop).toBe(target));
  });

  it("PageDown is instant when motion is off", async () => {
    document.documentElement.dataset.motion = "off";
    const grid = await renderHundred();
    fireEvent.keyDown(grid, { key: "PageDown" });
    expect(grid.scrollTop).toBe(pageDownTarget(grid));
  });

  it("wheel input cancels a running jump animation", async () => {
    document.documentElement.dataset.motion = "normal";
    const grid = await renderHundred();
    fireEvent.keyDown(grid, { key: "PageDown" });
    // Wait until the animation is in flight, then interrupt it.
    await waitFor(() => expect(grid.scrollTop).toBeGreaterThan(0));
    fireEvent.wheel(grid);
    const at = grid.scrollTop;
    await new Promise((r) => setTimeout(r, 300));
    expect(grid.scrollTop).toBe(at); // frozen at the interruption point
  });
});

describe("row-count footer (audit #92)", () => {
  it("shows the stored total row count after loading", async () => {
    queryPageMock.mockResolvedValue(page([[1, "a"], [2, "b"]]));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row").length).toBe(2));
    const footer = view.container.querySelector(".nv-grid-footer");
    expect(footer).not.toBeNull();
    expect(footer?.textContent).toBe(t.editor.rowCount(2));
    expect(footer?.getAttribute("role")).toBe("status");
  });

  it("uses the singular form for one row", async () => {
    queryPageMock.mockResolvedValue(page([[1, "a"]]));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row").length).toBe(1));
    expect(view.container.querySelector(".nv-grid-footer")?.textContent).toBe(
      t.editor.rowCount(1),
    );
  });

  it("shows zero rows for an empty result set", async () => {
    queryPageMock.mockResolvedValue(page([]));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.textContent).toContain(t.editor.noRows));
    expect(view.container.querySelector(".nv-grid-footer")?.textContent).toBe(
      t.editor.rowCount(0),
    );
  });

  it("shows match-of-total while filtering", async () => {
    queryPageMock.mockResolvedValue(page([[1, "alpha"], [2, "beta"], [3, "gamma"]], 3));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row").length).toBe(3));

    act(() => window.dispatchEvent(new CustomEvent("nv-grid-filter")));
    fireEvent.change(view.container.querySelector(".nv-grid-filter-input") as HTMLInputElement, {
      target: { value: "alp" },
    });
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row").length).toBe(1));
    expect(view.container.querySelector(".nv-grid-footer")?.textContent).toBe(
      t.editor.filterMatchCount(1, 3),
    );
  });

  it("shows zero matches when the filter matches nothing", async () => {
    queryPageMock.mockResolvedValue(page([[1, "alpha"]], 1));
    const view = render(<ResultGrid resultId="r1" />);
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row").length).toBe(1));

    act(() => window.dispatchEvent(new CustomEvent("nv-grid-filter")));
    fireEvent.change(view.container.querySelector(".nv-grid-filter-input") as HTMLInputElement, {
      target: { value: "zzz" },
    });
    await waitFor(() => expect(view.container.textContent).toContain(t.editor.noFilterMatches));
    expect(view.container.querySelector(".nv-grid-footer")?.textContent).toBe(
      t.editor.filterMatchCount(0, 1),
    );
  });

  it("no footer while loading or after a load error", async () => {
    queryPageMock.mockResolvedValue(page([[1, "a"]]));
    const loading = render(<ResultGrid resultId="r1" />);
    expect(loading.container.textContent).toContain(t.editor.loadingResults);
    expect(loading.container.querySelector(".nv-grid-footer")).toBeNull();
    cleanup();

    queryPageMock.mockRejectedValue(new Error("boom"));
    const errored = render(<ResultGrid resultId="r2" />);
    await waitFor(() => expect(errored.container.textContent).toContain("boom"));
    expect(errored.container.querySelector(".nv-grid-footer")).toBeNull();
  });
});

// Perf pass §4: the memoized row must skip re-render when props are unchanged
// (a scroll-only window shift keeps every visible row's props identical) and
// must re-render when the row data or selection changes.
describe("ResultRow memoization (perf pass §4)", () => {
  const onCtx = (): void => {};

  it("identical props skip the render; a changed row re-renders", () => {
    resultRowRenders.count = 0;
    const row = ["a", 1];
    const el = (r: unknown[] | null, selectedCol: number | null) => (
      <ResultRow
        rowIndex={0}
        row={r}
        colCount={2}
        template="80px 1fr 1fr"
        selectedCol={selectedCol}
        nullLabel="NULL"
        onCtx={onCtx}
      />
    );
    const view = render(el(row, null));
    expect(resultRowRenders.count).toBe(1);

    // Same row identity + same selection → memo skips the render body.
    view.rerender(el(row, null));
    expect(resultRowRenders.count).toBe(1);

    // Changed row data → re-render with the new content.
    view.rerender(el(["b", 2], null));
    expect(resultRowRenders.count).toBe(2);
    expect(view.container.textContent).toContain("b");
    expect(view.container.textContent).not.toContain("a");

    // Changed selection → re-render.
    view.rerender(el(["b", 2], 1));
    expect(resultRowRenders.count).toBe(3);
  });

  it("a null row (unfetched window) renders empty cells and re-renders on data arrival", () => {
    resultRowRenders.count = 0;
    const row = ["x", "y"];
    const view = render(
      <ResultRow rowIndex={5} row={null} colCount={2} template="80px 1fr 1fr" selectedCol={null} nullLabel="NULL" onCtx={onCtx} />,
    );
    expect(view.container.querySelectorAll(".nv-grid-td").length).toBe(3); // gutter + 2 empty
    expect(view.container.textContent).not.toContain("NULL");
    view.rerender(
      <ResultRow rowIndex={5} row={row} colCount={2} template="80px 1fr 1fr" selectedCol={null} nullLabel="NULL" onCtx={onCtx} />,
    );
    expect(resultRowRenders.count).toBe(2);
    expect(view.container.textContent).toContain("x");
  });
});
