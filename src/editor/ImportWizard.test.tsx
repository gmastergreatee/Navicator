// @vitest-environment jsdom
/**
 * CSV import wizard contract (src/editor/ImportWizard.tsx): the three steps
 * (File -> Mapping -> Run), the table enumeration chain (root -> database ->
 * schema -> tables) with selected-node preselection, preview on file pick and
 * on every option change, case-insensitive header auto-mapping, the mapping
 * gate (no mapped columns -> Next disabled), execute with the mapping array,
 * progress filtered by connection id, cancel via the first event's import_id
 * (rejection = already done), report + open-table, preview/run error surfacing
 * with retry, unmapped NOT NULL warning (excludes identity/computed/defaulted,
 * clears on mapping, silent when engine meta is absent), scrim close, and
 * unmount cancelling an in-flight import.
 */

import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ImportWizard, { __resetLastOptions } from "./ImportWizard";
import { defaultImportOptions, type ConnectionSummary, type ImportProgress } from "../api";
import { en as t } from "../i18n/en";

const mocks = vi.hoisted(() => ({
  useApp: vi.fn(),
  requestCloseImport: vi.fn(),
  browseCatalog: vi.fn(),
  importPreview: vi.fn(),
  importExecute: vi.fn(),
  importCancel: vi.fn(),
  open: vi.fn(),
  listen: vi.fn(),
  openGridTab: vi.fn(),
}));

vi.mock("../state/store", () => ({
  useApp: () => mocks.useApp(),
  requestCloseImport: mocks.requestCloseImport,
}));

vi.mock("../api", async () => {
  const actual = await vi.importActual<typeof import("../api")>("../api");
  return {
    ...actual,
    browseCatalog: mocks.browseCatalog,
    importPreview: mocks.importPreview,
    importExecute: mocks.importExecute,
    importCancel: mocks.importCancel,
  };
});

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.open }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));
vi.mock("./workspace", () => ({ openGridTab: mocks.openGridTab }));

const CONNECTION = {
  id: "conn1",
  name: "c",
  engine: "mssql",
  host: "h",
  port: 1433,
  database: "TestDb",
  user: "u",
  auth_mode: "sql",
  tls: false,
  color: null,
  note: null,
  has_password: false,
  group_id: null,
  created_at: 0,
  updated_at: 0,
  config: {},
} as unknown as ConnectionSummary;

const DB = { id: "database:TestDb", kind: "database", label: "TestDb", has_children: true, meta: {} };
const SCH = { id: "schema:TestDb:dbo", kind: "schema", label: "dbo", has_children: true, meta: {} };
const TBL = { id: "table:TestDb:dbo:Orders", kind: "table", label: "Orders", has_children: true, meta: {} };
const COLS = [
  { id: "column:TestDb:dbo:Orders:Id", kind: "column", label: "Id", has_children: false, meta: { type: "Int" } },
  { id: "column:TestDb:dbo:Orders:Name", kind: "column", label: "Name", has_children: false, meta: { type: "Nvarchar" } },
];

const PREVIEW = {
  delimiter: ",",
  header: ["id", "NAME"],
  columns: [
    { index: 0, name: "id", guess: "int" },
    { index: 1, name: "NAME", guess: "string" },
  ],
  rows: [
    [1, "a"],
    [2, "b"],
  ],
  data_rows: 2,
};

const REPORT = {
  inserted: 2,
  failed: 0,
  batches_committed: 1,
  batches_failed: 0,
  cancelled: false,
  elapsed_ms: 42,
  errors: [],
};

const onClose = vi.fn();

function mount() {
  return render(<ImportWizard connection={CONNECTION} onClose={onClose} />);
}

const overlay = (view: ReturnType<typeof mount>) => view.container.querySelector(".import-overlay")!;

function btn(view: ReturnType<typeof mount>, label: string): HTMLButtonElement | undefined {
  return [...view.container.querySelectorAll<HTMLButtonElement>(".import-overlay button")].find(
    (b) => b.textContent === label,
  );
}

/** The last progress callback handed to listen() (null when none). */
let progressCb: ((ev: { payload: ImportProgress }) => void) | null = null;

beforeEach(() => {
  __resetLastOptions();
  onClose.mockReset();
  mocks.requestCloseImport.mockReset();
  mocks.useApp.mockReturnValue({ importClosing: false, selectedNode: null });
  mocks.browseCatalog.mockImplementation(async (_id: string, parent: string) => {
    if (parent === "") return [DB];
    if (parent === DB.id) return [SCH];
    if (parent === SCH.id) return [TBL];
    if (parent === TBL.id) return COLS;
    return [];
  });
  mocks.importPreview.mockResolvedValue(structuredClone(PREVIEW));
  mocks.importExecute.mockResolvedValue(structuredClone(REPORT));
  mocks.importCancel.mockResolvedValue(undefined);
  mocks.open.mockResolvedValue("C:\\data\\in.csv");
  progressCb = null;
  mocks.listen.mockImplementation(async (_name: string, cb: (ev: { payload: ImportProgress }) => void) => {
    progressCb = cb;
    return vi.fn();
  });
  mocks.openGridTab.mockReset();
});

afterEach(cleanup);

/** Walk the wizard to the mapping step with a picked file + preview. */
async function toMapping(view: ReturnType<typeof mount>) {
  fireEvent.click(btn(view, t.import.selectFile)!);
  await waitFor(() => expect(overlay(view).querySelector(".import-preview-grid")).not.toBeNull());
  const sel = overlay(view).querySelector<HTMLSelectElement>(
    'select[aria-label="' + t.import.targetTable + '"]',
  )!;
  fireEvent.change(sel, { target: { value: TBL.id } });
  await waitFor(() => expect(btn(view, t.import.next)!.disabled).toBe(false));
  fireEvent.click(btn(view, t.import.next)!);
  await waitFor(() =>
    expect(overlay(view).querySelector(".import-mapping-table")).not.toBeNull(),
  );
}

/** Walk the wizard to the run step (mapping auto-applied). */
async function toRun(view: ReturnType<typeof mount>) {
  await toMapping(view);
  fireEvent.click(btn(view, t.import.next)!);
  await waitFor(() => expect(btn(view, t.import.run)).not.toBeUndefined());
}

describe("step 1: file", () => {
  it("enumerates target tables and renders the picker", async () => {
    const view = mount();
    await waitFor(() => {
      const sel = overlay(view).querySelector<HTMLSelectElement>(
        'select[aria-label="' + t.import.targetTable + '"]',
      );
      expect(sel).not.toBeNull();
      expect([...sel!.options].some((o) => o.value === TBL.id)).toBe(true);
    });
  });

  it("audit #123: a failed file dialog surfaces an error; retrying clears it", async () => {
    mocks.open.mockRejectedValueOnce(new Error("dialog boom"));
    const view = mount();
    await waitFor(() => expect(btn(view, t.import.selectFile)).not.toBeUndefined());
    fireEvent.click(btn(view, t.import.selectFile)!);
    await waitFor(() => {
      const err = overlay(view).querySelector(".import-error");
      expect(err).not.toBeNull();
      expect(err!.textContent).toContain("dialog boom");
    });
    // The next click picks the default path again — the error must clear.
    fireEvent.click(btn(view, t.import.selectFile)!);
    await waitFor(() => expect(overlay(view).querySelector(".import-error")).toBeNull());
    await waitFor(() =>
      expect(overlay(view).querySelector(".import-preview-grid")).not.toBeNull(),
    );
    expect(overlay(view).querySelector(".import-path")?.textContent).toBe("C:\\data\\in.csv");
  });

  it("preselects the selected tree node when it is a table", async () => {
    mocks.useApp.mockReturnValue({
      importClosing: false,
      selectedNode: { ...TBL, label: "Orders" },
    });
    const view = mount();
    await waitFor(() => {
      const sel = overlay(view).querySelector<HTMLSelectElement>(
        'select[aria-label="' + t.import.targetTable + '"]',
      );
      expect(sel?.value).toBe(TBL.id);
    });
  });

  it("enumerates the tree selection's database, not the connection default", async () => {
    // Selection lives in OtherDb while the connection defaults to TestDb: the
    // user's current context wins (a default-less connection used to enumerate
    // the first database instead).
    const DB2 = { id: "database:OtherDb", kind: "database", label: "OtherDb", has_children: true, meta: {} };
    const SCH2 = { id: "schema:OtherDb:dbo", kind: "schema", label: "dbo", has_children: true, meta: {} };
    const TBL2 = { id: "table:OtherDb:dbo:Invoices", kind: "table", label: "Invoices", has_children: true, meta: {} };
    mocks.browseCatalog.mockImplementation(async (_id: string, parent: string) => {
      if (parent === "") return [DB, DB2];
      if (parent === DB.id) return [SCH];
      if (parent === DB2.id) return [SCH2];
      if (parent === SCH.id) return [TBL];
      if (parent === SCH2.id) return [TBL2];
      if (parent === TBL.id) return COLS;
      return [];
    });
    mocks.useApp.mockReturnValue({
      importClosing: false,
      selectedNode: { ...TBL2 },
    });
    const view = mount();
    await waitFor(() => {
      const sel = overlay(view).querySelector<HTMLSelectElement>(
        'select[aria-label="' + t.import.targetTable + '"]',
      );
      expect(sel).not.toBeNull();
      expect([...sel!.options].map((o) => o.value)).toContain(TBL2.id);
      expect([...sel!.options].map((o) => o.value)).not.toContain(TBL.id);
    });
  });

  it("table enumeration error offers the Load tables retry", async () => {
    mocks.browseCatalog.mockRejectedValue(new Error("no session"));
    const view = mount();
    await waitFor(() => expect(btn(view, t.import.loadTables)).not.toBeUndefined());
    mocks.browseCatalog.mockImplementation(async (_id: string, parent: string) => {
      if (parent === "") return [DB];
      if (parent === DB.id) return [SCH];
      if (parent === SCH.id) return [TBL];
      if (parent === TBL.id) return COLS;
      return [];
    });
    fireEvent.click(btn(view, t.import.loadTables)!);
    await waitFor(() => {
      const sel = overlay(view).querySelector<HTMLSelectElement>(
        'select[aria-label="' + t.import.targetTable + '"]',
      );
      expect(sel?.value).toBe("");
    });
  });

  it("an empty table list still offers the Load tables retry", async () => {
    // No selection, no default, and the only database holds no user tables:
    // the message tells the user to press "Load tables" — so the button must
    // exist in the empty state, not only after an error.
    mocks.browseCatalog.mockImplementation(async (_id: string, parent: string) => {
      if (parent === "") return [DB];
      if (parent === DB.id) return [SCH];
      return [];
    });
    const view = mount();
    await waitFor(() => {
      expect(overlay(view).textContent).toContain(t.import.noTables);
      expect(btn(view, t.import.loadTables)).not.toBeUndefined();
    });
    mocks.browseCatalog.mockImplementation(async (_id: string, parent: string) => {
      if (parent === "") return [DB];
      if (parent === DB.id) return [SCH];
      if (parent === SCH.id) return [TBL];
      if (parent === TBL.id) return COLS;
      return [];
    });
    fireEvent.click(btn(view, t.import.loadTables)!);
    await waitFor(() => {
      const sel = overlay(view).querySelector<HTMLSelectElement>(
        'select[aria-label="' + t.import.targetTable + '"]',
      );
      expect(sel).not.toBeNull();
      expect([...sel!.options].map((o) => o.value)).toContain(TBL.id);
    });
  });

  it("falls back to a database with user tables when the first has none", async () => {
    // Default-less connection: alphabetical first database (master-like) has
    // zero user tables; the scan must continue until one yields tables.
    const EMPTY_DB = { id: "database:AaaDb", kind: "database", label: "AaaDb", has_children: true, meta: {} };
    const EMPTY_SCH = { id: "schema:AaaDb:dbo", kind: "schema", label: "dbo", has_children: true, meta: {} };
    mocks.browseCatalog.mockImplementation(async (_id: string, parent: string) => {
      if (parent === "") return [EMPTY_DB, DB];
      if (parent === EMPTY_DB.id) return [EMPTY_SCH];
      if (parent === EMPTY_SCH.id) return [];
      if (parent === DB.id) return [SCH];
      if (parent === SCH.id) return [TBL];
      if (parent === TBL.id) return COLS;
      return [];
    });
    const view = render(
      <ImportWizard
        connection={{ ...CONNECTION, database: null } as unknown as ConnectionSummary}
        onClose={onClose}
      />,
    );
    await waitFor(() => {
      const sel = overlay(view).querySelector<HTMLSelectElement>(
        'select[aria-label="' + t.import.targetTable + '"]',
      );
      expect(sel).not.toBeNull();
      expect([...sel!.options].map((o) => o.value)).toContain(TBL.id);
      expect([...sel!.options].map((o) => o.value)).not.toContain(EMPTY_DB.id);
    });
  });

  it("picking a file previews with the default options", async () => {
    const view = mount();
    await waitFor(() =>
      expect(
        overlay(view).querySelector('select[aria-label="' + t.import.targetTable + '"]'),
      ).not.toBeNull(),
    );
    fireEvent.click(btn(view, t.import.selectFile)!);
    await waitFor(() => expect(mocks.importPreview).toHaveBeenCalledTimes(1));
    expect(mocks.importPreview).toHaveBeenCalledWith("C:\\data\\in.csv", defaultImportOptions());
    expect(overlay(view).querySelector(".import-preview-grid td")).not.toBeNull();
    expect(overlay(view).textContent).toContain("2 data rows");
  });

  it("preview error surfaces and the file button flips to Change file", async () => {
    mocks.importPreview.mockRejectedValue(new Error("bad csv"));
    const view = mount();
    fireEvent.click(btn(view, t.import.selectFile)!);
    await waitFor(() => expect(overlay(view).textContent).toContain("bad csv"));
    expect(btn(view, t.import.changeFile)).not.toBeUndefined();
  });

  it("changing an option re-previews with the new options", async () => {
    const view = mount();
    fireEvent.click(btn(view, t.import.selectFile)!);
    await waitFor(() => expect(mocks.importPreview).toHaveBeenCalledTimes(1));
    const delim = overlay(view).querySelector<HTMLSelectElement>(
      'select[aria-label="' + t.import.delimiter + '"]',
    )!;
    fireEvent.change(delim, { target: { value: ";" } });
    await waitFor(() => expect(mocks.importPreview).toHaveBeenCalledTimes(2));
    expect(mocks.importPreview.mock.calls[1][1]).toMatchObject({ delimiter: ";" });
  });

  it("header-only file shows the empty-preview note", async () => {
    mocks.importPreview.mockResolvedValue({ ...structuredClone(PREVIEW), rows: [], data_rows: 0 });
    const view = mount();
    fireEvent.click(btn(view, t.import.selectFile)!);
    await waitFor(() => expect(overlay(view).textContent).toContain(t.import.previewEmpty));
  });

  it("Next stays disabled until file + target + preview exist", async () => {
    const view = mount();
    await waitFor(() => expect(btn(view, t.import.next)).not.toBeUndefined());
    expect(btn(view, t.import.next)!.disabled).toBe(true);
    fireEvent.click(btn(view, t.import.selectFile)!);
    await waitFor(() => expect(mocks.importPreview).toHaveBeenCalledTimes(1));
    expect(btn(view, t.import.next)!.disabled).toBe(true); // no target yet
    const sel = overlay(view).querySelector<HTMLSelectElement>(
      'select[aria-label="' + t.import.targetTable + '"]',
    )!;
    fireEvent.change(sel, { target: { value: TBL.id } });
    await waitFor(() => expect(btn(view, t.import.next)!.disabled).toBe(false));
  });
});

describe("step 2: mapping", () => {
  it("auto-maps case-insensitively and previews the first mapped insert", async () => {
    const view = mount();
    await toMapping(view);
    const selects = [...overlay(view).querySelectorAll<HTMLSelectElement>(".import-mapping-table select")];
    expect(selects.map((s) => s.value)).toEqual(["Id", "Name"]);
    expect(overlay(view).textContent).toContain("Id=1");
    expect(overlay(view).textContent).toContain('Name="a"');
  });

  it("skip clears a mapping and disables Next when nothing is mapped", async () => {
    const view = mount();
    await toMapping(view);
    const selects = [...overlay(view).querySelectorAll<HTMLSelectElement>(".import-mapping-table select")];
    fireEvent.change(selects[0], { target: { value: "" } });
    fireEvent.change(selects[1], { target: { value: "" } });
    await waitFor(() => expect(btn(view, t.import.next)!.disabled).toBe(true));
  });

  it("Back returns to the file step", async () => {
    const view = mount();
    await toMapping(view);
    fireEvent.click(btn(view, t.import.back)!);
    await waitFor(() =>
      expect(overlay(view).querySelector(".import-preview-grid")).not.toBeNull(),
    );
  });

  it("warns on unmapped NOT NULL columns with no default, excluding identity/computed/defaulted", async () => {
    // Only AttendanceID qualifies: NOT NULL, not identity, not computed, no
    // DEFAULT, and left unmapped (auto-map only covers id/NAME headers).
    const META_COLS = [
      { id: "c:Id", kind: "column", label: "Id", has_children: false, meta: { type: "Int", nullable: false, identity: true, default: null } },
      { id: "c:Name", kind: "column", label: "Name", has_children: false, meta: { type: "Nvarchar", nullable: false, identity: false, computed: false, default: "N/A" } },
      { id: "c:Salary", kind: "column", label: "Salary", has_children: false, meta: { type: "Int", nullable: false, identity: false, computed: true, default: null } },
      { id: "c:AttendanceID", kind: "column", label: "AttendanceID", has_children: false, meta: { type: "Int", nullable: false, identity: false, computed: false, default: null } },
      { id: "c:Notes", kind: "column", label: "Notes", has_children: false, meta: { type: "Nvarchar", nullable: true, default: null } },
    ];
    mocks.browseCatalog.mockImplementation(async (_id: string, parent: string) => {
      if (parent === "") return [DB];
      if (parent === DB.id) return [SCH];
      if (parent === SCH.id) return [TBL];
      if (parent === TBL.id) return META_COLS;
      return [];
    });
    const view = mount();
    await toMapping(view);
    await waitFor(() => {
      const warn = overlay(view).querySelector('[data-testid="unmapped-notnull"]');
      expect(warn).not.toBeNull();
      expect(warn!.textContent).toContain(t.import.unmappedNotNull);
      expect(warn!.textContent).toContain("AttendanceID");
      expect(warn!.textContent).not.toContain("Id,");
      expect(warn!.textContent).not.toContain("Salary");
      expect(warn!.textContent).not.toContain("Notes");
      expect(warn!.textContent).not.toContain("Name");
    });
  });

  it("no warning when the mapping covers the NOT NULL column", async () => {
    // CSV header "attid" does NOT case-insensitively match the table column
    // "AttendanceID", so the auto-map leaves it unmapped and the warning shows;
    // mapping it manually must clear the warning.
    const META_COLS = [
      { id: "c:id", kind: "column", label: "id", has_children: false, meta: { type: "Int", nullable: true, default: null } },
      { id: "c:AttendanceID", kind: "column", label: "AttendanceID", has_children: false, meta: { type: "Int", nullable: false, default: null } },
    ];
    mocks.browseCatalog.mockImplementation(async (_id: string, parent: string) => {
      if (parent === "") return [DB];
      if (parent === DB.id) return [SCH];
      if (parent === SCH.id) return [TBL];
      if (parent === TBL.id) return META_COLS;
      return [];
    });
    mocks.importPreview.mockResolvedValue({
      delimiter: ",",
      header: ["id", "attid"],
      columns: [
        { index: 0, name: "id", guess: "int" },
        { index: 1, name: "attid", guess: "int" },
      ],
      rows: [[1, 7]],
      data_rows: 1,
    });
    const view = mount();
    await toMapping(view);
    // Warning shown first (AttendanceID unmapped)...
    await waitFor(() =>
      expect(overlay(view).querySelector('[data-testid="unmapped-notnull"]')).not.toBeNull(),
    );
    // ...and gone once the user maps it.
    const selects = [...overlay(view).querySelectorAll<HTMLSelectElement>(".import-mapping-table select")];
    fireEvent.change(selects[1]!, { target: { value: "AttendanceID" } });
    await waitFor(() =>
      expect(overlay(view).querySelector('[data-testid="unmapped-notnull"]')).toBeNull(),
    );
  });

  it("no warning when engine column meta is absent", async () => {
    // Bare COLS (no nullable keys): unknown nullability must not warn.
    const view = mount();
    await toMapping(view);
    await waitFor(() => expect(overlay(view).querySelector(".import-mapping-table")).not.toBeNull());
    expect(overlay(view).querySelector('[data-testid="unmapped-notnull"]')).toBeNull();
  });
});

describe("step 3: run", () => {
  it("executes with the mapping array and shows the report", async () => {
    const view = mount();
    await toRun(view);
    fireEvent.click(btn(view, t.import.run)!);
    await waitFor(() => expect(mocks.importExecute).toHaveBeenCalledTimes(1));
    expect(mocks.importExecute).toHaveBeenCalledWith("conn1", TBL.id, "C:\\data\\in.csv", defaultImportOptions(), [
      { csv_index: 0, column: "Id" },
      { csv_index: 1, column: "Name" },
    ]);
    await waitFor(() =>
      expect(overlay(view).textContent).toContain("2 inserted"),
    );
    expect(btn(view, t.import.openTable)).not.toBeUndefined();
  });

  it("audit #124: the report lines come from the i18n catalog", async () => {
    const view = mount();
    await toRun(view);
    fireEvent.click(btn(view, t.import.run)!);
    await waitFor(() => expect(overlay(view).textContent).toContain("2 inserted"));
    // The catalog template, filled with pluralized counts (Fix #2 kept).
    const line = [...overlay(view).querySelectorAll("p.import-meta")]
      .map((p) => p.textContent ?? "")
      .find((x) => x.includes(" ms"));
    expect(line).toBe("2 inserted · 0 failed · 1 batch committed · 0 failed · 42 ms");
  });

  it("audit #124: the cancelled note is catalog-driven with plural counts", async () => {
    mocks.importExecute.mockResolvedValue({ ...REPORT, cancelled: true, inserted: 1 });
    const view = mount();
    await toRun(view);
    fireEvent.click(btn(view, t.import.run)!);
    await waitFor(() => expect(overlay(view).textContent).toContain("Cancelled after 1 row."));
  });

  it("progress updates only for this connection", async () => {
    const view = mount();
    await toRun(view);
    mocks.importExecute.mockReturnValue(new Promise(() => {})); // keep the run open
    fireEvent.click(btn(view, t.import.run)!);
    await waitFor(() => expect(progressCb).not.toBeNull());
    progressCb!({
      payload: {
        import_id: "imp-1",
        connection_id: "other",
        rows_done: 5,
        total_rows: 10,
        batch: 1,
        elapsed_ms: 10,
        eta_ms: 10,
      },
    });
    expect(overlay(view).textContent).toContain(t.import.running);
    progressCb!({
      payload: {
        import_id: "imp-1",
        connection_id: "conn1",
        rows_done: 5,
        total_rows: 10,
        batch: 1,
        elapsed_ms: 10,
        eta_ms: 2000,
      },
    });
    await waitFor(() => expect(overlay(view).textContent).toContain("5 / 10"));
  });

  it("the live progress readout is a polite status region (audit #71)", async () => {
    const view = mount();
    await toRun(view);
    mocks.importExecute.mockReturnValue(new Promise(() => {})); // keep the run open
    fireEvent.click(btn(view, t.import.run)!);
    await waitFor(() => {
      const live = overlay(view).querySelector("p.import-meta[role='status']");
      expect(live).not.toBeNull();
      expect(live!.getAttribute("aria-live")).toBe("polite");
    });
  });

  it("cancel signals the first event's import id; rejection is swallowed", async () => {
    const view = mount();
    await toRun(view);
    mocks.importExecute.mockReturnValue(new Promise(() => {}));
    fireEvent.click(btn(view, t.import.run)!);
    await waitFor(() => expect(progressCb).not.toBeNull());
    progressCb!({
      payload: {
        import_id: "imp-9",
        connection_id: "conn1",
        rows_done: 1,
        total_rows: 10,
        batch: 1,
        elapsed_ms: 1,
        eta_ms: 1,
      },
    });
    mocks.importCancel.mockRejectedValueOnce(new Error("already done"));
    fireEvent.click(btn(view, t.import.cancelImport)!);
    await waitFor(() => expect(mocks.importCancel).toHaveBeenCalledWith("imp-9"));
  });

  it("run failure surfaces with a Retry button", async () => {
    const view = mount();
    await toRun(view);
    mocks.importExecute.mockRejectedValueOnce(new Error("boom"));
    fireEvent.click(btn(view, t.import.run)!);
    await waitFor(() => expect(overlay(view).textContent).toContain("boom"));
    expect(btn(view, t.import.retry)).not.toBeUndefined();
    fireEvent.click(btn(view, t.import.retry)!);
    await waitFor(() => expect(mocks.importExecute).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(overlay(view).textContent).toContain("2 inserted"));
  });

  it("open table opens the grid tab and closes the wizard", async () => {
    const view = mount();
    await toRun(view);
    fireEvent.click(btn(view, t.import.run)!);
    await waitFor(() => expect(btn(view, t.import.openTable)).not.toBeUndefined());
    fireEvent.click(btn(view, t.import.openTable)!);
    expect(mocks.openGridTab).toHaveBeenCalledWith("conn1", TBL.id, "Orders");
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("overlay chrome", () => {
  it("scrim click and Cancel request the closing phase", async () => {
    const view = mount();
    fireEvent.click(overlay(view));
    expect(mocks.requestCloseImport).toHaveBeenCalledTimes(1);
    fireEvent.click(btn(view, t.import.cancel)!);
    expect(mocks.requestCloseImport).toHaveBeenCalledTimes(2);
  });

  it("unmounting mid-run cancels the in-flight import", async () => {
    const view = mount();
    await toRun(view);
    mocks.importExecute.mockReturnValue(new Promise(() => {}));
    fireEvent.click(btn(view, t.import.run)!);
    await waitFor(() => expect(progressCb).not.toBeNull());
    progressCb!({
      payload: {
        import_id: "imp-7",
        connection_id: "conn1",
        rows_done: 1,
        total_rows: 9,
        batch: 1,
        elapsed_ms: 1,
        eta_ms: 1,
      },
    });
    view.unmount();
    await waitFor(() => expect(mocks.importCancel).toHaveBeenCalledWith("imp-7"));
  });
});

describe("focus restore (audit #82)", () => {
  it("unmounting restores focus to the trigger element", () => {
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();
    const view = mount();
    view.unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});

describe("step indicator a11y (audit #84)", () => {
  const stepLis = (view: ReturnType<typeof mount>) =>
    [...overlay(view).querySelectorAll<HTMLElement>(".import-steps li")];

  it("marks only the current step with aria-current=step", async () => {
    const view = mount();
    const lis = stepLis(view);
    expect(lis).toHaveLength(3);
    expect(lis[0]!.getAttribute("aria-current")).toBe("step");
    expect(lis[1]!.hasAttribute("aria-current")).toBe(false);
    expect(lis[2]!.hasAttribute("aria-current")).toBe(false);

    await toMapping(view);
    const lis2 = stepLis(view);
    expect(lis2[0]!.hasAttribute("aria-current")).toBe(false);
    expect(lis2[1]!.getAttribute("aria-current")).toBe("step");
    expect(lis2[2]!.hasAttribute("aria-current")).toBe(false);

    // toRun() restarts from step 1, so advance manually from here.
    fireEvent.click(btn(view, t.import.next)!);
    await waitFor(() => expect(btn(view, t.import.run)).not.toBeUndefined());
    const lis3 = stepLis(view);
    expect(lis3[0]!.hasAttribute("aria-current")).toBe(false);
    expect(lis3[1]!.hasAttribute("aria-current")).toBe(false);
    expect(lis3[2]!.getAttribute("aria-current")).toBe("step");
  });
});

// Audit #138: one scrollable body region sits between the pinned header and
// the pinned footer, so a 460x330 window scrolls instead of letting the
// footer overlap the Delimiter row.
describe("scrollable body contract (audit #138)", () => {
  it("the file step keeps one .import-body holding every fieldset", async () => {
    const view = mount();
    await waitFor(() => expect(overlay(view).querySelector(".import-body")).not.toBeNull());
    const bodies = overlay(view).querySelectorAll(".import-body");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.querySelectorAll("fieldset")).toHaveLength(3);
    const footer = overlay(view).querySelector("footer")!;
    // The footer is pinned OUTSIDE the body: a sibling of the card content.
    expect(bodies[0]!.contains(footer)).toBe(false);
    expect(footer.parentElement?.className).toContain("import-wizard-card");
  });

  it("the mapping step renders its fieldset inside the same body region", async () => {
    const view = mount();
    await toMapping(view);
    const bodies = overlay(view).querySelectorAll(".import-body");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.querySelector(".import-mapping-table")).not.toBeNull();
    expect(bodies[0]!.contains(overlay(view).querySelector("footer"))).toBe(false);
  });

  it("the run step renders its fieldset inside the body region", async () => {
    const view = mount();
    await toRun(view);
    const bodies = overlay(view).querySelectorAll(".import-body");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.querySelectorAll("fieldset")).toHaveLength(1);
    expect(bodies[0]!.contains(overlay(view).querySelector("footer"))).toBe(false);
  });
});
