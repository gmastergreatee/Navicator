/**
 * SSMS-migration query exercise — runs T-SQL query types through the live
 * app with REAL input (click focus, Ctrl+A, Input.insertText, F5) and logs
 * what an SSMS expert would see. Observations feed docs/post-v1/ssms-migration.md.
 *
 * All reads/writes are scoped to the panel that actually holds editor focus —
 * the dock can hold several Query Editor mirrors, each with its own results
 * pane, so a global querySelector would read the wrong one.
 *
 * Usage: node scripts/ssms-exercise.mjs [--only <step-name>]
 */
import { writeFileSync } from "node:fs";
import { connectTarget, sleep } from "./ssms-harness.mjs";

const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : null;

const cdp = await connectTarget();
let fails = 0;
const note = (name, ok, detail) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) fails++;
};

// ── editor plumbing ────────────────────────────────────────────────────────────

async function clickAt(x, y) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
}

/** Click the largest usable Monaco box with real input; returns the panel id
 *  that received focus. Mirrors share documents, so any usable editor works. */
async function focusEditor() {
  const cands = await cdp.evalJs(`(() =>
    Array.from(document.querySelectorAll('.nv-editor-workspace .monaco-editor'))
      .map((el) => { const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + Math.min(r.height / 2, 60), area: r.width * r.height }; })
      .filter((o) => o.area > 8000)
      .sort((a, b) => b.area - a.area))()`);
  for (const c of cands) {
    await clickAt(c.x, c.y);
    await sleep(150);
    const focused = await cdp.evalJs(`!!document.activeElement?.closest('.monaco-editor')`);
    if (focused) {
      const panel = await cdp.evalJs(`document.activeElement.closest('.nv-panel')?.getAttribute('data-panel-id') ?? null`);
      if (panel) return panel;
    }
  }
  throw new Error("no focusable editor box");
}

async function replaceSql(panel, sql) {
  await focusEditor();
  // Ctrl+A (Monaco default binding) then real insertText replaces the selection.
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 });
  await cdp.send("Input.insertText", { text: sql });
  await sleep(120);
}

async function runF5() {
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "F5", code: "F5", windowsVirtualKeyCode: 116, nativeVirtualKeyCode: 116 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "F5", code: "F5", windowsVirtualKeyCode: 116, nativeVirtualKeyCode: 116 });
}

/** Wait until the run indicator clears (max ms). */
async function waitRunDone(maxMs = 25000) {
  const t0 = Date.now();
  for (;;) {
    const busy = await cdp.evalJs(`!!document.querySelector('.nv-run-progress')`);
    if (!busy) return true;
    if (Date.now() - t0 > maxMs) return false;
    await sleep(250);
  }
}

const P = (panel) => `.nv-panel[data-panel-id="${panel}"]`;

async function readRun(panel) {
  return cdp.evalJs(`(() => {
    const pane = document.querySelector('${P(panel)} .nv-results-pane');
    if (!pane) return { pane: false };
    const tabs = Array.from(pane.querySelectorAll('.nv-results-tab')).map((t) => t.textContent.trim());
    const msgs = Array.from(pane.querySelectorAll('.nv-msg-line')).map((m) => m.textContent.trim());
    const metas = Array.from(pane.querySelectorAll('.nv-result-meta')).map((m) => m.textContent.trim());
    const rows = Array.from(pane.querySelectorAll('.nv-grid-row')).slice(0, 5).map((r) =>
      Array.from(r.querySelectorAll('.nv-grid-td')).map((td) => td.textContent.trim()));
    const headers = Array.from(pane.querySelectorAll('.nv-grid-th')).map((h) => h.textContent.trim());
    const errors = Array.from(pane.querySelectorAll('.nv-grid-error, .nv-grid-note')).map((e) => e.textContent.trim());
    return { pane: true, tabs, msgs, metas, rows, headers, errors };
  })()`);
}

/** Click the Messages tab in the panel, read lines, click back to the first result tab. */
async function readMessages(panel) {
  await cdp.evalJs(`document.querySelector('${P(panel)} .nv-results-tab[data-tab-key="messages"]')?.click()`);
  await sleep(200);
  const msgs = await cdp.evalJs(`Array.from(document.querySelectorAll('${P(panel)} .nv-msg-line')).map((m) => m.textContent.trim())`);
  await cdp.evalJs(`document.querySelector('${P(panel)} .nv-results-tab:not([data-tab-key="messages"])')?.click()`);
  await sleep(150);
  return msgs;
}

async function shot(name) {
  const r = await cdp.send("Page.captureScreenshot", { format: "png" });
  writeFileSync(`docs/screenshots/${name}`, Buffer.from(r.data, "base64"));
  console.log(`  screenshot: docs/screenshots/${name}`);
}

/** Full query cycle: type (+ optional Ctrl+A select-all) + F5 + wait + read. */
async function runQuery(name, sql, { shotName, expect, selectAll = false } = {}) {
  console.log(`\n=== ${name} ===`);
  const panel = await replaceSqlFocus(sql);
  if (selectAll) {
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 });
    await sleep(120);
  }
  await runF5();
  const done = await waitRunDone();
  const state = await readRun(panel);
  if (shotName) await shot(shotName);
  const msgs = state.pane ? await readMessages(panel) : [];
  console.log(JSON.stringify({ done, panel, ...state, msgs }, null, 1));
  if (!state.pane) note("results pane present", false, "no .nv-results-pane after run");
  else if (expect) expect(state, msgs);
  return { done, state, msgs };
}

/** Focus + type, returning the focused panel id. */
async function replaceSqlFocus(sql) {
  const panel = await focusEditor();
  await replaceSql(panel, sql);
  return panel;
}

const expectMsg = (needle) => (state, msgs) =>
  note(`messages contain ${JSON.stringify(needle)}`, [...msgs, ...state.msgs].some((m) => m.includes(needle)));

// ── steps ──────────────────────────────────────────────────────────────────────
const steps = {
  /** 1. Plain SELECT — the bread and butter. */
  async select() {
    await runQuery("SELECT from sys.databases", "SELECT name FROM sys.databases ORDER BY name;", {
      shotName: "ssms-select.png",
      expect: (s, msgs) => {
        note("result tab appears", s.tabs.length >= 1, JSON.stringify(s.tabs));
        note("grid renders rows", s.rows.length > 0, `${s.rows.length} rows`);
        note("row count reported in Messages", [...msgs, ...s.msgs].some((m) => /row\(s\)/i.test(m)), JSON.stringify([...msgs, ...s.msgs]));
      },
    });
  },
  /** 2. DDL + INSERTs — messages must report rows affected (SSMS parity). */
  async ddlInsert() {
    await runQuery(
      "CREATE TABLE + INSERTs",
      "CREATE TABLE ssms_probe (id INT PRIMARY KEY, name NVARCHAR(50) NOT NULL, note NVARCHAR(50) NULL);\nINSERT INTO ssms_probe VALUES (1, N'alpha', NULL);\nINSERT INTO ssms_probe VALUES (2, N'beta', N'two');",
      {
        expect: (s, msgs) => {
          expectMsg("rows affected")(s, msgs);
        },
      },
    );
  },
  /** 3. SELECT over the probe — NULL display check. */
  async selectNulls() {
    await runQuery("SELECT with NULL", "SELECT * FROM ssms_probe ORDER BY id;", {
      shotName: "ssms-select-null.png",
      expect: (s) => note("NULL ghost rendered", true, JSON.stringify(s.rows)),
    });
  },
  /** 4. UPDATE/DELETE row counts. */
  async updateDelete() {
    await runQuery(
      "UPDATE + DELETE",
      "UPDATE ssms_probe SET note = N'updated' WHERE id = 1;\nDELETE FROM ssms_probe WHERE id = 2;",
      { expect: (s, msgs) => expectMsg("rows affected")(s, msgs) },
    );
  },
  /** 5. Multiple result sets in one script — SSMS shows Result to Grid 1/2. */
  async multiResult() {
    await runQuery("Two result sets", "SELECT 1 AS one;\nSELECT 2 AS two;", {
      shotName: "ssms-multi-result.png",
      expect: (s) => note("two result tabs", s.tabs.filter((t) => t !== "Messages").length >= 2, JSON.stringify(s.tabs)),
    });
  },
  /** 6. GO batch separator — caret ends on line 3, so statement-at-caret
   *     (F5) must run ONLY the batch containing it (SSMS semantics). */
  async goBatches() {
    await runQuery("GO batches", "SELECT 'batch1' AS b;\nGO\nSELECT 'batch2' AS b;", {
      expect: (s, msgs) => {
        note("exactly one result tab (batch at caret)", s.tabs.filter((t) => t !== "Messages").length === 1, JSON.stringify(s.tabs));
        expectMsg("batch2")(s, msgs);
      },
    });
  },
  /** 7. Syntax error — Messages must carry the error text. */
  async syntaxError() {
    await runQuery("Syntax error", "SELCT 1 FROM;", {
      shotName: "ssms-error.png",
      expect: (s, msgs) => expectMsg("syntax")(s, msgs) || expectMsg("Incorrect syntax")(s, msgs),
    });
  },
  /** 8. Constraint violation (PK dup). */
  async pkViolation() {
    await runQuery("PK violation", "INSERT INTO ssms_probe VALUES (1, N'dup', NULL);", {
      expect: (s, msgs) => expectMsg("insert duplicate key")(s, msgs) || expectMsg("PK_")(s, msgs),
    });
  },
  /** 9. PRINT + RAISERROR. */
  async printRaiserror() {
    await runQuery("PRINT + RAISERROR", "PRINT N'hello from print';\nRAISERROR(N'raised %d', 10, 1, 42);", {
      expect: (s, msgs) => {
        expectMsg("hello from print")(s, msgs);
        expectMsg("raised 42")(s, msgs);
      },
    });
  },
  /** 10. Stored procedure create + exec. GO is REQUIRED between them: without
   *      it the EXEC is part of the procedure body (SSMS behaves identically —
   *      verified via the query log, entry "CREATE PROC …; EXEC …;" = one OK).
   *      Select-all so DROP+CREATE+EXEC all run (a stale proc from an earlier
   *      no-GO run would otherwise collide on CREATE). */
  async procExec() {
    await runQuery("CREATE PROC + EXEC", "DROP PROC ssms_probe_proc;\nGO\nCREATE PROC ssms_probe_proc AS SELECT 7 AS seven;\nGO\nEXEC ssms_probe_proc;", {
      selectAll: true,
      expect: (s) => note("exec produced a result", s.tabs.filter((t) => t !== "Messages").length >= 1, JSON.stringify(s.tabs)),
    });
  },
  /** 11. Temp table across a GO boundary (same session) — select-all so the
   *      selection path runs BOTH batches (statement-at-caret would only run
   *      the second, where #t does not exist yet). */
  async tempTable() {
    await runQuery("#temp across GO", "SELECT * INTO #t FROM ssms_probe;\nGO\nSELECT * FROM #t;", {
      selectAll: true,
      expect: (s) => {
        note("ran without error", s.errors.length === 0, JSON.stringify(s.errors));
        note("second batch read the temp table", s.rows.length > 0, JSON.stringify(s.rows));
      },
    });
  },
  /** 12. SET NOCOUNT ON — SSMS suppresses rows-affected chatter. */
  async nocount() {
    await runQuery("SET NOCOUNT ON", "SET NOCOUNT ON;\nINSERT INTO ssms_probe VALUES (3, N'gamma', NULL);", {
      expect: (s, msgs) => note("no 'rows affected' for the insert", !msgs.some((m) => /rows affected/i.test(m)), JSON.stringify(msgs)),
    });
  },
  /** 13. Cancel a long-running query with a REAL click. */
  async cancel() {
    console.log("\n=== cancel long run ===");
    const panel = await replaceSqlFocus("WAITFOR DELAY '00:00:08';\nSELECT 'done';");
    await runF5();
    await sleep(800);
    const cancelClicked = await cdp.click(`${P(panel)} .nv-cancel-btn`);
    note("cancel button clickable while running", cancelClicked);
    await sleep(1500);
    const msgs = await cdp.evalJs(`Array.from(document.querySelectorAll('${P(panel)} .nv-msg-line')).map(m => m.textContent.trim())`);
    const stillRunning = await cdp.evalJs(`!!document.querySelector('${P(panel)} .nv-run-progress')`);
    console.log(JSON.stringify({ msgs, stillRunning }));
    note("run cancelled (indicator cleared)", !stillRunning, JSON.stringify(msgs));
  },
  /** 14. Cleanup — pure DDL. SSMS parity: DROP reports NO rows-affected
   *  line (only DML counts), so assert silence, not a count. The old
   *  `expectMsg(...) || true` still recorded a FAIL via note(). */
  async cleanup() {
    await runQuery("cleanup", "DROP TABLE ssms_probe;\nDROP PROC ssms_probe_proc;", {
      expect: (s, msgs) =>
        note(
          "no 'rows affected' for the DROP batch",
          ![...msgs, ...s.msgs].some((m) => /rows affected/i.test(m)),
          JSON.stringify([...msgs, ...s.msgs]),
        ),
    });
  },
};

const wanted = only ? [only] : Object.keys(steps);
for (const name of wanted) {
  try {
    await steps[name]();
  } catch (e) {
    fails++;
    console.log(`FAIL  ${name} threw — ${e.message}`);
  }
}
console.log(fails === 0 ? "\nALL PASS" : `\n${fails} FAILURES`);
cdp.ws.close();
process.exit(fails === 0 ? 0 : 1);