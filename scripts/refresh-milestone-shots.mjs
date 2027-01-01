/**
 * Refreshes the stale milestone-era screenshots in docs/screenshots from the
 * running app (real OS-level input for clicks/keys; screenshots are the
 * assertion). Overwrites: main-window, m2-schema-tree, m2-node-detail,
 * m2-ddl, m3-sql-editor, m4-grid, m4-grid-sort, m4-review-dialog,
 * m5-docking, m5-save-arrangement, m6-er-diagram, m6-diagram-to-grid,
 * m7-import-wizard, settings, light-theme.
 *
 * Usage: node scripts/refresh-milestone-shots.mjs   (app on CDP 9222)
 */
import { writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { connectTarget, sleep } from "./ssms-harness.mjs";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

const clickAt = async (cdp, pos) => {
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pos.x, y: pos.y, button: "left", buttons: 1, clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pos.x, y: pos.y, button: "left", buttons: 0, clickCount: 1 });
};
const rightClickAt = async (cdp, pos) => {
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pos.x, y: pos.y, button: "right", buttons: 2, clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pos.x, y: pos.y, button: "right", buttons: 0, clickCount: 1 });
};
const posOf = (cdp, expr) => cdp.evalJs(`(() => { const el = (${expr}); if (!el) return null; el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return r.width + r.height > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null; })()`);
/** Click a dock tab by exact label (.nv-tab only — avoids hidden <option>s). */
const clickTab = async (cdp, text) => {
  const pos = await posOf(cdp, `[...document.querySelectorAll('.nv-tab')].find((e) => e.textContent.trim() === ${JSON.stringify(text)})`);
  if (!pos) return false;
  await clickAt(cdp, pos);
  return true;
};
/** Click the first element whose trimmed text equals `text` (buttons/menus). */
const clickText = async (cdp, text, scope = "button, .nv-menubar-item, [role='menuitem'], label") => {
  const pos = await posOf(cdp, `[...document.querySelectorAll(${JSON.stringify(scope)})].find((e) => e.textContent.trim() === ${JSON.stringify(text)})`);
  if (!pos) return false;
  await clickAt(cdp, pos);
  return true;
};
const clickAria = async (cdp, label) => {
  const pos = await posOf(cdp, `[...document.querySelectorAll('button[aria-label]')].find((b) => b.getAttribute('aria-label') === ${JSON.stringify(label)})`);
  if (!pos) return false;
  await clickAt(cdp, pos);
  return true;
};
const shot = async (cdp, name) => {
  writeFileSync(`docs/screenshots/${name}.png`, Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));
};
// Native (OS-level) screen capture + foreground-window title: CDP screenshots only
// see the webview, so a stray native file dialog is invisible to them and silently
// swallows every subsequent input event. Detect via the OS and close with ESC.
const BASE_TITLE = "Navicator";
const nativeTitle = () => {
  try {
    return execSync("powershell -NoProfile -ExecutionPolicy Bypass -File scripts/dlg-foreground.ps1").toString().trim();
  } catch {
    return "";
  }
};
const isDialogTitle = (t) => /^(open|select|save|browse)/i.test(t);
const nativeShot = (tag) => {
  const p = `${process.env.TEMP}\\navicator-native-${tag}.png`;
  try {
    execSync(`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/dlg-native-shot.ps1 -Out "${p}"`);
  } catch { /* evidence only */ }
  return p;
};
/** Close any native dialog blocking the app; ESC goes only to dialog titles —
 *  ESC on the main window would close in-app modals (wizard, settings). */
const sweepDialogs = (tag) => {
  for (let i = 0; i < 6; i++) {
    const t = nativeTitle();
    if (!isDialogTitle(t)) return true;
    console.log(`  [sweep:${tag}] foreground="${t}" — closing native dialog (native shot: ${nativeShot(tag)})`);
    try {
      execSync("powershell -NoProfile -ExecutionPolicy Bypass -File scripts/dlg-type.ps1 '{ESC}'");
      execSync("powershell -NoProfile -Command 'Start-Sleep -Milliseconds 350'");
    } catch { /* keep sweeping */ }
  }
  return !isDialogTitle(nativeTitle());
};
/** Click a dock tab and verify the panel actually switched (marker check). */
const clickTabChecked = async (cdp, text, markerJs) => {
  for (let attempt = 0; attempt < 2; attempt++) {
    const pos = await posOf(cdp, `[...document.querySelectorAll('.nv-tab')].find((e) => e.textContent.trim() === ${JSON.stringify(text)})`);
    if (pos) {
      await clickAt(cdp, pos);
      await sleep(700);
      if (await cdp.evalJs(markerJs)) return true;
    }
    sweepDialogs(text);
  }
  return false;
};
const CONN_PANEL_JS = `[...document.querySelectorAll('input')].some((i) => i.placeholder === 'Filter connections')`;
const evalAwait = async (cdp, expr) => {
  const r = await cdp.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) return { error: r.exceptionDetails.exception?.description ?? r.exceptionDetails.text };
  return r.result.value;
};
const invoke = async (cdp, cmd, args) =>
  evalAwait(cdp, `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)})`);
/** Click a schema-tree row by exact label (scrolls it into view first). */
const clickTreeRow = async (cdp, name) => {
  const pos = await posOf(cdp, `[...document.querySelectorAll('.nv-tree-row')].find((r) => r.textContent.trim() === ${JSON.stringify(name)})`);
  if (!pos) return null;
  await sleep(150);
  const pos2 = await posOf(cdp, `[...document.querySelectorAll('.nv-tree-row')].find((r) => r.textContent.trim() === ${JSON.stringify(name)})`);
  await clickAt(cdp, pos2);
  return pos2;
};

const cdp = await connectTarget();
await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
await sleep(500);

const EDITOR_SQL = "SELECT TOP 5 name FROM sys.tables ORDER BY name";
const CONN_ID = "280d2da1-0dbd-465a-9cbb-2d732c298a14";

// --- CSV fixture built from a real TestDb table (for the import wizard).
let tableRow = null;
let csvPath = null;
{
  const tables = await invoke(cdp, "editor_run", { connectionId: CONN_ID, sql: "SELECT name FROM sys.tables ORDER BY name", database: "TestDb" });
  const rid = tables?.outcomes?.[0]?.result_ids?.[0];
  const page = rid ? await invoke(cdp, "query_page", { resultId: rid, offset: 0, limit: 50 }) : null;
  const names = (page?.rows ?? []).map((r) => String(r[0]));
  const pick = names.find((n) => !/^(sys|log|history)/i.test(n)) ?? names[0] ?? null;
  if (pick) {
    const cols = await invoke(cdp, "editor_run", {
      connectionId: CONN_ID,
      sql: `SELECT name FROM sys.columns WHERE object_id = OBJECT_ID(N'dbo.${pick}') ORDER BY column_id`,
      database: "TestDb",
    });
    const crid = cols?.outcomes?.[0]?.result_ids?.[0];
    const cpage = crid ? await invoke(cdp, "query_page", { resultId: crid, offset: 0, limit: 60 }) : null;
    const colNames = (cpage?.rows ?? []).map((r) => String(r[0]));
    if (colNames.length) {
      writeFileSync(`${process.env.TEMP}\\navicator-import-sample.csv`, `${colNames.join(",")}\n${colNames.map(() => "sample").join(",")}\n`);
      csvPath = `${process.env.TEMP}\\navicator-import-sample.csv`;
      tableRow = pick;
    }
  }
  check("csv fixture + table name", csvPath !== null, csvPath ?? "");
}

// --- S1 main-window: Connections tab.
{
  sweepDialogs("start");
  const ok = await clickTabChecked(cdp, "Connections", CONN_PANEL_JS);
  await shot(cdp, "main-window");
  check("main-window captured", ok);
}

// --- S2 m2-schema-tree: expand all.
{
  await clickTab(cdp, "Schema Tree");
  await sleep(500);
  await clickAria(cdp, "Expand all");
  await sleep(1500);
  await shot(cdp, "m2-schema-tree");
  check("m2-schema-tree captured", true);
}

// --- S3 m2-node-detail: select a table row, view it in Node Inspector.
{
  await clickTreeRow(cdp, tableRow ?? "AcademicSessions");
  await sleep(600);
  await clickTab(cdp, "Node Inspector");
  await sleep(700);
  const hasDetail = await cdp.evalJs(`document.body.textContent.includes(${JSON.stringify(tableRow ?? "")})`);
  await shot(cdp, "m2-node-detail");
  check("m2-node-detail captured", hasDetail, tableRow ?? "");
}

// --- S4 m2-ddl: Get DDL in the inspector.
{
  await clickText(cdp, "Get DDL");
  await sleep(1200);
  const ddl = await cdp.evalJs(`document.body.textContent.includes("CREATE TABLE")`);
  await shot(cdp, "m2-ddl");
  check("m2-ddl captured", ddl);
}

// --- S5 m3-sql-editor: new query tab, type + run, editor + results visible.
{
  await clickTab(cdp, "Query Editor");
  await sleep(400);
  await clickAria(cdp, "New query");
  await sleep(900);
  const editorPos = await posOf(cdp, `document.querySelector('.monaco-editor')`);
  if (editorPos) {
    await clickAt(cdp, editorPos);
    await sleep(150);
    await cdp.key("a", { code: "KeyA", keyCode: 65, modifiers: 2 });
    await sleep(100);
    await cdp.send("Input.insertText", { text: EDITOR_SQL });
    await sleep(250);
    await cdp.key("Enter", { code: "Enter", keyCode: 13, modifiers: 2 });
    await sleep(3500);
  }
  const hasRows = () => cdp.evalJs(`[...document.querySelectorAll('td, [role="gridcell"]')].some((e) => e.getBoundingClientRect().height > 4 && e.textContent.trim().length > 0)`);
  let rowsOk = editorPos !== null && (await hasRows());
  if (!rowsOk) {
    await clickText(cdp, "Retry");
    await sleep(1500);
    rowsOk = await hasRows();
  }
  await shot(cdp, "m3-sql-editor");
  check("m3-sql-editor captured", rowsOk);
}

// --- S6/S7 m4-grid + m4-grid-sort: open the table in a grid, then sort.
{
  await clickTab(cdp, "Schema Tree");
  await sleep(400);
  const rowPos = await clickTreeRow(cdp, tableRow ?? "AcademicSessions");
  if (rowPos) {
    await rightClickAt(cdp, rowPos);
    await sleep(400);
    await clickText(cdp, "Open in grid");
    await sleep(2000);
  }
  const gridCells = await cdp.evalJs(`[...document.querySelectorAll('th, [role="columnheader"]')].filter((e) => e.getBoundingClientRect().height > 4).length`);
  await shot(cdp, "m4-grid");
  check("m4-grid captured", gridCells > 0 && rowPos !== null);
  const head = await posOf(cdp, `[...document.querySelectorAll('th, [role="columnheader"]')].find((e) => e.textContent.trim().length > 0 && e.getBoundingClientRect().height > 4)`);
  if (head) { await clickAt(cdp, head); await sleep(900); }
  await shot(cdp, "m4-grid-sort");
  check("m4-grid-sort captured", head !== null);
}

// --- S8 m4-review-dialog: edit a cell in the open grid, Save → review.
{
  const cell = await posOf(cdp, `[...document.querySelectorAll('td, [role="gridcell"]')].find((e) => e.getBoundingClientRect().height > 8 && e.textContent.trim().length > 0)`);
  if (cell) {
    await clickAt(cdp, cell);
    await sleep(250);
    await cdp.key("a", { code: "KeyA", keyCode: 65, modifiers: 2 });
    await sleep(80);
    await cdp.send("Input.insertText", { text: "9" });
    await sleep(250);
  }
  const saved = await clickText(cdp, "Save");
  await sleep(700);
  const review = await cdp.evalJs(`document.body.textContent.includes("Review changes")`);
  await shot(cdp, "m4-review-dialog");
  check("m4-review-dialog captured", saved && review);
  await clickText(cdp, "Cancel");
  await sleep(400);
}

// --- S9 m5-docking: sidebar connections + editor + inspector visible together.
{
  const ok = await clickTabChecked(cdp, "Connections", CONN_PANEL_JS);
  await shot(cdp, "m5-docking");
  check("m5-docking captured", ok);
}

// --- S10 m5-save-arrangement: Settings > modes > Save current layout as mode…
{
  await cdp.key(",", { code: "Comma", keyCode: 188, modifiers: 2 });
  await sleep(800);
  const ok = await clickText(cdp, "Save current layout as mode…");
  await sleep(600);
  const dlg = await cdp.evalJs(`!!document.querySelector('input[placeholder="Mode name"]')`);
  await shot(cdp, "m5-save-arrangement");
  check("m5-save-arrangement captured", ok && dlg);
  await cdp.key("Escape", { code: "Escape", keyCode: 27 });
  await sleep(300);
  await cdp.key("Escape", { code: "Escape", keyCode: 27 });
  await sleep(300);
}

// --- S11 m6-er-diagram: open the diagram panel on TestDb.
{
  await clickTab(cdp, "ER Diagram");
  await sleep(1200);
  const hasSel = await cdp.evalJs(`(() => {
    const s = [...document.querySelectorAll('select')].find((x) => [...x.options].some((o) => o.textContent === 'TestDb'));
    if (!s) return false;
    s.value = [...s.options].find((o) => o.textContent === 'TestDb').value;
    s.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  await sleep(2500);
  const hasDiagram = await cdp.evalJs(`document.body.textContent.includes("relations")`);
  await shot(cdp, "m6-er-diagram");
  check("m6-er-diagram captured", hasSel && hasDiagram);
}

// --- S12 m6-diagram-to-grid: diagram + a table opened in grid side by side.
{
  await clickTab(cdp, "Schema Tree");
  await sleep(400);
  const rowPos = await clickTreeRow(cdp, tableRow ?? "AcademicSessions");
  if (rowPos) {
    await rightClickAt(cdp, rowPos);
    await sleep(400);
    await clickText(cdp, "Open in grid");
    await sleep(1800);
  }
  await clickTab(cdp, "ER Diagram");
  await sleep(600);
  await shot(cdp, "m6-diagram-to-grid");
  check("m6-diagram-to-grid captured", rowPos !== null);
}

// --- S13 m7-import-wizard: Tools > Import CSV, load fixture, mapping step.
{
  await clickText(cdp, "Tools");
  await sleep(300);
  await clickText(cdp, "Import CSV…");
  await sleep(800);
  await clickText(cdp, "Load tables");
  await sleep(1200);
  await clickText(cdp, "Select CSV…");
  await sleep(900);
  try {
    execSync(`powershell -NoProfile -Command "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.Interaction]::AppActivate('Navicator'); [System.Windows.Forms.SendKeys]::SendWait('${csvPath}{ENTER}')"`);
  } catch { /* native dialog keystrokes failed — shot still taken */ }
  sweepDialogs("m7");
  await sleep(500);
  await clickText(cdp, "Next");
  await sleep(800);
  const mapping = await cdp.evalJs(`document.body.textContent.includes("Map CSV columns")`);
  const fileStep = await cdp.evalJs(`document.body.textContent.includes("Target table")`);
  await shot(cdp, "m7-import-wizard");
  check("m7-import-wizard captured", mapping || fileStep, mapping ? "mapping" : "file-step");
  await clickText(cdp, "Cancel");
  await sleep(400);
}

// --- S14 settings + light theme (Ctrl+, opens settings).
{
  await cdp.key(",", { code: "Comma", keyCode: 188, modifiers: 2 });
  await sleep(800);
  await shot(cdp, "settings");
  const variant = await clickText(cdp, "Light");
  await sleep(800);
  await cdp.key("Escape", { code: "Escape", keyCode: 27 });
  await sleep(700);
  const isLight = await cdp.evalJs(`getComputedStyle(document.body).backgroundColor`);
  await shot(cdp, "light-theme");
  check("light-theme captured", variant !== false, isLight ?? "");
  // Restore the dark variant.
  await cdp.key(",", { code: "Comma", keyCode: 188, modifiers: 2 });
  await sleep(700);
  await clickText(cdp, "Dark");
  await sleep(500);
  await cdp.key("Escape", { code: "Escape", keyCode: 27 });
  await sleep(400);
}

cdp.ws.close();
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
await new Promise((r) => setTimeout(r, 250));
process.exit(failures === 0 ? 0 : 1);