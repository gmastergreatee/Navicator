/**
 * R1.4 GUI test: SSMS-style output modes (Results to Grid/Text/File).
 *
 * Real OS-level input only (CDP mouse/key/clipboard) — eval reads state.
 * Asserts:
 *  - the output toggle renders with Grid preselected,
 *  - Text mode appends aligned rows (incl. a NULL cell) to Messages,
 *  - File mode logs export paths and the files exist on disk,
 *  - Clear results wipes the text buffer.
 * Saves docs/screenshots/r1-4-{grid,text,file}.png as visual evidence.
 *
 * Usage: node scripts/r1-4-output-mode.mjs   (app must run with CDP port 9222)
 */
import { existsSync, readFileSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { connectTarget, sleep } from "./ssms-harness.mjs";

const QUERY =
  "SELECT TOP 5 n, 'row-' + CAST(n AS varchar(20)) AS label, " +
  "CASE WHEN n = 2 THEN NULL ELSE 'x' END AS maybe_null " +
  "FROM (SELECT ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS n " +
  "FROM sys.all_columns a, sys.all_columns b) t";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

const clickAt = async (cdp, pos) => {
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pos.x, y: pos.y, button: "left", buttons: 1, clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pos.x, y: pos.y, button: "left", buttons: 0, clickCount: 1 });
};

const cdp = await connectTarget();

// Enlarge the webview viewport so the results pane and Messages log are fully
// visible in the evidence screenshots (emulation = screenshot sizing only).
await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
await sleep(500);

// --- 0. Preflight: dismiss welcome, select the LiveDb connection, ensure a tab.
const welcomeBtn = await cdp.evalJs(`(() => {
  const dlg = document.querySelector('[role="dialog"][aria-label="Welcome"]');
  const btn = dlg?.querySelector('button[aria-label*="lose"], .nv-icon-btn');
  if (!btn) return null;
  const r = btn.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
if (welcomeBtn) {
  await clickAt(cdp, welcomeBtn);
  await sleep(600);
}
const connPos = await cdp.evalJs(`(() => {
  const el = document.querySelector('button.nv-conn-main');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
check("connection row visible", connPos !== null);
if (connPos) {
  await clickAt(cdp, connPos);
  await sleep(2500);
}
if (!(await cdp.evalJs(`document.querySelectorAll('.monaco-editor').length`))) {
  await cdp.click(".nv-new-tab-btn");
  await sleep(800);
}

// The results pane (and its output toggle) only mounts once a run has
// content, so the mode reset happens after the first run below.
const clickModeBtn = async (label) => {
  for (let i = 0; i < 30; i += 1) {
    const pos = await cdp.evalJs(`(() => {
      const btn = [...document.querySelectorAll('.nv-output-mode-btn')].find((b) => b.textContent === ${JSON.stringify(label)});
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (pos) {
      await clickAt(cdp, pos);
      return true;
    }
    await sleep(200);
  }
  return false;
};
// --- 1. Focus the editor, paste the query, run. ---
const editorPos = await cdp.evalJs(`(() => {
  const el = document.querySelector('.nv-editor .monaco-editor, .monaco-editor');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x + Math.min(r.width / 2, 400), y: r.y + 40 };
})()`);
check("editor visible", editorPos !== null);
if (!editorPos) {
  console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
  cdp.ws.close();
  await new Promise((r) => setTimeout(r, 250));
  process.exit(failures === 0 ? 0 : 1);
}
await clickAt(cdp, editorPos);
await sleep(150);
await cdp.key("a", { code: "KeyA", keyCode: 65, modifiers: 2 }); // Ctrl+A
await sleep(100);
await cdp.evalJs(`navigator.clipboard.writeText(${JSON.stringify(QUERY)}).then(() => true).catch(() => false)`);
await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "v", code: "KeyV", windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2 });
await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "v", code: "KeyV", windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2 });
await sleep(200);
check("run clicked", await cdp.click(".nv-run-btn"));

// --- 2. Wait for the grid (default mode) and capture baseline. ---
// The pane may sit on Messages from a previous run; keep opening the last
// Result tab (real click) until the grid renders, since the run may still
// be in flight when we start looking.
let rows = 0;
for (let i = 0; i < 40; i += 1) {
  const pos = await cdp.evalJs(`(() => {
    const tabs = [...document.querySelectorAll('.nv-results-tab[data-tab-key]')].filter((b) => b.dataset.tabKey !== "messages");
    const el = tabs[tabs.length - 1];
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (pos) await clickAt(cdp, pos);
  rows = await cdp.evalJs(`document.querySelectorAll('.nv-grid-row').length`);
  if (rows > 0) break;
  await sleep(250);
}
check("grid renders rows", rows > 0, `${rows} rows`);
// Enlarge the results pane with a real drag on the split handle so the
// Messages log and its rows are fully visible in the evidence screenshots.
const handle = await cdp.evalJs(`(() => {
  const el = document.querySelector('.nv-split-handle');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
if (handle) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: handle.x, y: handle.y, button: "left", buttons: 1, clickCount: 1 });
  for (let dy = 20; dy <= 260; dy += 20) {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: handle.x, y: handle.y - dy, button: "left", buttons: 1 });
    await sleep(30);
  }
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: handle.x, y: handle.y - 260, button: "left", buttons: 0, clickCount: 1 });
  await sleep(300);
}
// Normalize to Grid now that the pane is mounted, then verify the toggle.
check("reset mode to Grid", await clickModeBtn("Grid"));
await sleep(200);
const toggleBtns = await cdp.evalJs(`(() => {
  const btns = [...document.querySelectorAll('.nv-output-mode-btn')];
  return btns.map((b) => ({ label: b.textContent, pressed: b.getAttribute('aria-pressed') }));
})()`);
check("toggle shows Grid/Text/File with Grid active",
  toggleBtns.length === 3 &&
  toggleBtns[0].label === "Grid" && toggleBtns[0].pressed === "true" &&
  toggleBtns[1].label === "Text" && toggleBtns[2].label === "File",
  JSON.stringify(toggleBtns));
writeFileSync("docs/screenshots/r1-4-grid.png", Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));

// --- 3. Click Text: aligned rows must land in Messages. ---
const clickMode = async (label) => {
  const pos = await cdp.evalJs(`(() => {
    const btn = [...document.querySelectorAll('.nv-output-mode-btn')].find((b) => b.textContent === ${JSON.stringify(label)});
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (!pos) return false;
  await clickAt(cdp, pos);
  return true;
};
check("clicked Text", await clickMode("Text"));
let textLines = [];
for (let i = 0; i < 40; i += 1) {
  textLines = await cdp.evalJs(`[...document.querySelectorAll('.nv-msg-text')].map((e) => e.textContent)`);
  if (textLines.length) break;
  await sleep(250);
}
check("text mode renders aligned rows", textLines.length >= 6, `${textLines.length} lines`);
check("header present", textLines.some((l) => /n\s+label\s+maybe_null/.test(l)), textLines[0] ?? "");
check("NULL ghost rendered", textLines.some((l) => l.includes("NULL")));
check("result caption present", textLines.some((l) => l.startsWith("-- Result 1")), "");
writeFileSync("docs/screenshots/r1-4-text.png", Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));

// --- 4. Click File: export notes with paths; verify files on disk. ---
check("clicked File", await clickMode("File"));
let notes = [];
for (let i = 0; i < 40; i += 1) {
  notes = await cdp.evalJs(`[...document.querySelectorAll('.nv-msg-line.info')].map((e) => e.textContent)`);
  if (notes.length) break;
  await sleep(250);
}
check("file mode logs export path", notes.some((n) => /Exported \d+ rows? to .+\.csv/.test(n)), JSON.stringify(notes));
const exportPath = (notes.find((n) => /Exported/.test(n)) ?? "").match(/to (.+\.csv)/)?.[1] ?? "";
check("exported file exists on disk", exportPath !== "" && existsSync(exportPath), exportPath);
if (exportPath && existsSync(exportPath)) {
  const csv = readFileSync(exportPath, "utf8");
  check("csv content matches query", csv.includes("label") && csv.split("\n").length >= 5, `${csv.split("\n").length} lines`);
}
writeFileSync("docs/screenshots/r1-4-file.png", Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));

// --- 5. Clear results wipes the text buffer. ---
check("clicked Clear results", await cdp.click(".nv-results-clear"));
await sleep(400);
const afterClear = await cdp.evalJs(`document.querySelectorAll('.nv-msg-text').length`);
check("clear wipes text buffer", afterClear === 0, `${afterClear} lines remain`);

cdp.ws.close();
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
await new Promise((r) => setTimeout(r, 250));
process.exit(failures === 0 ? 0 : 1);
