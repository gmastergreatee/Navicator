/**
 * Perf pass §7 GUI test: a 100,000-row result grid in the running app.
 *
 * Real OS-level input only (CDP Input.dispatchMouseEvent / dispatchKeyEvent) —
 * eval is used solely to READ state and install measurement hooks. Asserts:
 *  - the query runs and the virtualized grid renders,
 *  - real wheel scrolls shift the window and page in later rows,
 *  - frame budget during scroll: p95 frame delta and long-task counts.
 * Saves docs/screenshots/perf-100k-grid.png as visual evidence.
 *
 * Usage: node scripts/perf-100k.mjs   (app must run with CDP port 9222)
 */
import { writeFileSync } from "node:fs";
import { connectTarget, sleep } from "./ssms-harness.mjs";

const QUERY =
  "SELECT TOP 100000 n, 'row-' + CAST(n AS varchar(20)) AS label " +
  "FROM (SELECT ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS n " +
  "FROM sys.all_columns a, sys.all_columns b, sys.all_columns c) t";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

const cdp = await connectTarget();

// --- 0. Preflight: dismiss welcome, select the LiveDb connection, ensure an
// editor tab exists (fresh boot lands on the welcome screen). ---
const welcomeBtn = await cdp.evalJs(`(() => {
  const dlg = document.querySelector('[role="dialog"][aria-label="Welcome"]');
  const btn = dlg?.querySelector('button[aria-label*="lose"], .nv-icon-btn');
  if (!btn) return null;
  const r = btn.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
if (welcomeBtn) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: welcomeBtn.x, y: welcomeBtn.y, button: "left", buttons: 1, clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: welcomeBtn.x, y: welcomeBtn.y, button: "left", buttons: 0, clickCount: 1 });
  await sleep(600);
}
const connPos = await cdp.evalJs(`(() => {
  const el = document.querySelector('button.nv-conn-main');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: el.textContent.trim().slice(0, 40) };
})()`);
check("connection row visible", connPos !== null, connPos ? connPos.text : "no .nv-conn-main");
if (connPos) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: connPos.x, y: connPos.y, button: "left", buttons: 1, clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: connPos.x, y: connPos.y, button: "left", buttons: 0, clickCount: 1 });
  await sleep(2500);
}
if (!(await cdp.evalJs(`document.querySelectorAll('.monaco-editor').length`))) {
  await cdp.click(".nv-new-tab-btn");
  await sleep(800);
}

// --- 1. Focus the editor, replace the text, run (real keystrokes/click). ---
const editorPos = await cdp.evalJs(`(() => {
  const el = document.querySelector('.nv-editor .monaco-editor, .monaco-editor');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x + Math.min(r.width / 2, 400), y: r.y + 40 };
})()`);
check("editor visible", editorPos !== null, editorPos ? "" : "no .monaco-editor found");
if (!editorPos) process.exit(1);

await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: editorPos.x, y: editorPos.y, button: "left", buttons: 1, clickCount: 1 });
await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: editorPos.x, y: editorPos.y, button: "left", buttons: 0, clickCount: 1 });
await sleep(150);
await cdp.key("a", { code: "KeyA", keyCode: 65, modifiers: 2 }); // Ctrl+A
await sleep(100);
// Real-input text entry: prefer a clipboard paste (Ctrl+V); fall back to
// char-only key events. The harness typeText (keyDown-with-text + char) makes
// Monaco insert every character twice — invalid SQL.
const clipOk = await cdp.evalJs(`navigator.clipboard.writeText(${JSON.stringify(QUERY)}).then(() => true).catch(() => false)`);
if (clipOk) {
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "v", code: "KeyV", windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "v", code: "KeyV", windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2 });
} else {
  for (const ch of QUERY) {
    await cdp.send("Input.dispatchKeyEvent", { type: "char", key: ch, text: ch });
  }
}
await sleep(200);
const runClicked = await cdp.click(".nv-run-btn");
check("run clicked", runClicked);

// --- 2. Wait for the virtualized grid + first page of rows. ---
let rows = 0;
for (let i = 0; i < 40; i += 1) {
  rows = await cdp.evalJs(`document.querySelectorAll('.nv-grid-row').length`);
  if (rows > 0) break;
  await sleep(250);
}
check("grid renders rows", rows > 0, `${rows} rows`);
if (!rows) {
  const diag = await cdp.evalJs(`(() => {
    const pane = document.querySelector('.nv-results-body');
    return pane ? pane.textContent.trim().slice(0, 300) : 'no results pane';
  })()`);
  console.log("diag results-pane:", diag);
}

// --- 3. Install frame/long-task measurement hooks (measurement, not input). ---
await cdp.evalJs(`(() => {
  window.__perf100k = { frames: [], longtasks: [], on: true };
  const po = new PerformanceObserver((l) => {
    for (const e of l.getEntries()) window.__perf100k.longtasks.push(Math.round(e.duration));
  });
  po.observe({ entryTypes: ["longtask"] });
  let last = performance.now();
  const loop = (t) => {
    window.__perf100k.frames.push(t - last);
    last = t;
    if (window.__perf100k.on) requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  return true;
})()`);

const windowState = () =>
  cdp.evalJs(`(() => {
    const idx = Array.from(document.querySelectorAll('.nv-grid-row')).map((r) => Number(r.getAttribute('aria-rowindex')));
    const scroller = document.querySelector('.nv-result-grid');
    return { min: Math.min(...idx), max: Math.max(...idx), top: scroller ? Math.round(scroller.scrollTop) : -1 };
  })()`);

const before = await windowState();

// --- 4. Real wheel scrolling down through the grid. ---
const scrollerPos = await cdp.evalJs(`(() => {
  const el = document.querySelector('.nv-result-grid');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
check("scroller visible", scrollerPos !== null);
if (!scrollerPos) {
  console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
  cdp.ws.close();
  await new Promise((r) => setTimeout(r, 250));
  process.exit(1);
}

for (let i = 0; i < 30; i += 1) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: scrollerPos.x, y: scrollerPos.y, deltaX: 0, deltaY: 600 });
  await sleep(45);
}
const after = await windowState();
check(
  "window shifted down",
  after.min > before.min && after.top > before.top,
  `rows ${before.min}-${before.max}@${before.top} -> ${after.min}-${after.max}@${after.top}`,
);

// --- 5. Read back frame budget + screenshot. ---
const perf = await cdp.evalJs(`(() => {
  window.__perf100k.on = false;
  const f = window.__perf100k.frames.slice(1).sort((a, b) => a - b);
  const p = (q) => (f.length ? Math.round(f[Math.min(f.length - 1, Math.floor(f.length * q))]) : -1);
  return { frames: f.length, p50: p(0.5), p95: p(0.95), max: f.length ? Math.round(f[f.length - 1]) : -1, longtasks: window.__perf100k.longtasks };
})()`);
console.log(`frame stats: ${JSON.stringify(perf)}`);
check("p95 frame delta within 50ms budget", perf.p95 >= 0 && perf.p95 <= 50, `p95=${perf.p95}ms max=${perf.max}ms`);
check(
  "no long task over 250ms",
  perf.longtasks.every((d) => d <= 250),
  perf.longtasks.length ? `longtasks=${JSON.stringify(perf.longtasks)}` : "none",
);

const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
writeFileSync("docs/screenshots/perf-100k-grid.png", Buffer.from(shot.data, "base64"));
console.log("saved docs/screenshots/perf-100k-grid.png");

cdp.ws.close();
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
// Give the closing WebSocket handle time to drain — process.exit mid-close
// trips a libuv assertion on Windows (UV_HANDLE_CLOSING).
await new Promise((r) => setTimeout(r, 250));
process.exit(failures === 0 ? 0 : 1);
