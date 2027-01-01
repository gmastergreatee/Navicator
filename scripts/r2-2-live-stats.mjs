/**
 * R2.2 GUI test: live query statistics overlay (sys.dm_exec_query_profiles).
 *
 * Real OS-level input only (CDP mouse/key/clipboard); eval only reads state
 * for timing gates — the assertions are then checked VISUALLY against the
 * saved screenshots (intermittent UI issues show up in pixels, not DOM).
 * DOM timing gates:
 *  - the live badge (.nv-plan-live) appears on operators while a heavy run
 *    is in flight,
 *  - the live note (.nv-plan-live-note) renders,
 *  - selecting a badged node shows "Live rows" in the details strip,
 *  - the overlay clears when the run finishes (Run button returns).
 * Saves docs/screenshots/r2-2-{plan,live,details,cleared}.png as evidence.
 *
 * Usage: node scripts/r2-2-live-stats.mjs   (app must run with CDP port 9222)
 */
import { writeFileSync } from "node:fs";
import { connectTarget, sleep } from "./ssms-harness.mjs";

// Heavy recursive-join CTE — x < 12000 keeps the GUI run quick (seconds)
// while still far exceeding the 250 ms live cadence mid-run. The backend live
// test uses x < 30000 (~20 s) for the same purpose server-side.
const QUERY =
  "WITH n AS (SELECT 1 AS x UNION ALL SELECT x + 1 FROM n WHERE x < 12000) " +
  "SELECT COUNT(*) AS c FROM n a JOIN n b ON a.x < b.x " +
  "OPTION (MAXRECURSION 32767)";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

const clickAt = async (cdp, pos) => {
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pos.x, y: pos.y, button: "left", buttons: 1, clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pos.x, y: pos.y, button: "left", buttons: 0, clickCount: 1 });
};

const paste = async (cdp, text) => {
  await cdp.key("a", { code: "KeyA", keyCode: 65, modifiers: 2 });
  await sleep(100);
  await cdp.evalJs(`navigator.clipboard.writeText(${JSON.stringify(text)}).then(() => true).catch(() => false)`);
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "v", code: "KeyV", windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "v", code: "KeyV", windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2 });
  await sleep(250);
};

const shot = async (cdp, name) => {
  writeFileSync(`docs/screenshots/${name}.png`, Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));
};

const cdp = await connectTarget();

// Enlarge the viewport so the editor + plan panel are fully visible.
await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await sleep(500);

// --- 0. Preflight: dismiss welcome, select the connection, ensure a tab. ---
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
const connTab = await cdp.evalJs(`(() => {
  const el = [...document.querySelectorAll('.nv-tab')].find((t) => t.textContent.trim() === "Connections");
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
if (connTab) {
  await clickAt(cdp, connTab);
  await sleep(400);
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
// Mount the Query Editor panel via its dock tab, then ensure a tab exists.
const qeTab = await cdp.evalJs(`(() => {
  const el = [...document.querySelectorAll('.nv-tab')].find((t) => t.textContent.trim() === "Query Editor");
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
check("query editor dock tab visible", qeTab !== null);
if (qeTab) {
  await clickAt(cdp, qeTab);
  await sleep(800);
}
if (!(await cdp.evalJs(`document.querySelectorAll('.monaco-editor').length`))) {
  check("new-tab button click", await cdp.click(".nv-new-tab-btn"));
  await sleep(800);
}

// --- 1. Focus the editor, paste the heavy query. ---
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
await paste(cdp, QUERY);

// --- 2. Estimated-plan baseline: the plan button still works. ---
check("plan button click", await cdp.click(".nv-editor-actions .nv-plan-btn"));
let nodes = [];
for (let i = 0; i < 60; i += 1) {
  nodes = await cdp.evalJs(`document.querySelectorAll('.nv-plan-tree .nv-plan-node').length`);
  if (nodes) break;
  await sleep(250);
}
check("plan tree renders operators", nodes >= 2, `${nodes} operators`);
await shot(cdp, "r2-2-plan");

// --- 3. Run the heavy query; the live badge must appear mid-run. ---
check("run button click", await cdp.click(".nv-editor-actions .nv-run-btn"));
// The run switches the dock to the results panel; the plan panel must be
// re-activated so its poll effect is mounted (inactive panels unmount).
const planTab = await cdp.evalJs(`(() => {
  const el = [...document.querySelectorAll('.nv-tab')].find((t) => t.textContent.trim() === "Execution Plan");
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
check("execution plan dock tab visible", planTab !== null);
if (planTab) {
  await clickAt(cdp, planTab);
  await sleep(400);
}
let liveSeen = null;
for (let i = 0; i < 120; i += 1) {
  const badges = await cdp.evalJs(`[...document.querySelectorAll('.nv-plan-live')].map((e) => e.textContent)`);
  if (badges.length) {
    liveSeen = badges;
    await shot(cdp, "r2-2-live");
    break;
  }
  await sleep(250);
}
check("live badge appears mid-run", liveSeen !== null && liveSeen.every((t) => /^[\d,]+ live$/.test(t)), JSON.stringify(liveSeen));
const note = await cdp.evalJs(`document.querySelector('.nv-plan-live-note')?.textContent ?? ''`);
check("live note renders", /Live rows-in-flight/.test(note), note.slice(0, 80));

// --- 4. Details strip shows the live count of a badged operator. ---
const rowPos = await cdp.evalJs(`(() => {
  const el = document.querySelector('.nv-plan-node:has(.nv-plan-live)');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x + Math.min(r.width / 2, 300), y: r.y + r.height / 2 };
})()`);
check("badged operator row clickable", rowPos !== null);
if (rowPos) await clickAt(cdp, rowPos);
await sleep(300);
const details = await cdp.evalJs(`(() => {
  const aside = document.querySelector('.nv-plan-details');
  if (!aside) return null;
  return [...aside.querySelectorAll('dt')].map((dt) => dt.textContent);
})()`);
check("details strip shows Live rows", details !== null && details.includes("Live rows"), JSON.stringify(details));
await shot(cdp, "r2-2-details");
const closePos = await cdp.evalJs(`(() => {
  const btn = document.querySelector('.nv-plan-details .nv-icon-btn');
  if (!btn) return null;
  const r = btn.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
if (closePos) await clickAt(cdp, closePos);
await sleep(250);

// --- 5. The overlay clears when the run finishes. ---
// The run ending is signalled by the cancel button disappearing (the dock
// may sit on any panel; the plan panel keeps polling until running=false).
// Window is generous: a loaded machine can stretch the heavy query well
// past its nominal duration (observed 150 s at x < 30000 under load).
let cleared = false;
for (let i = 0; i < 360; i += 1) {
  const st = await cdp.evalJs(`(() => ({
    badges: document.querySelectorAll('.nv-plan-live').length,
    cancel: !!document.querySelector('.nv-cancel-btn'),
  }))()`);
  if (st.badges === 0 && !st.cancel) {
    cleared = true;
    break;
  }
  await sleep(250);
}
check("overlay clears after the run", cleared);
await shot(cdp, "r2-2-cleared");

cdp.ws.close();
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
await new Promise((r) => setTimeout(r, 250));
process.exit(failures === 0 ? 0 : 1);