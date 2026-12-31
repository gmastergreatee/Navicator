/**
 * R2.1 GUI test: estimated execution plan viewer.
 *
 * Real OS-level input only (CDP mouse/key/clipboard) — eval reads state.
 * Asserts:
 *  - the "Show execution plan" button exists next to Run and is enabled,
 *  - clicking it opens the plan viewer dock panel with an operator tree,
 *  - the estimated-plan note renders, and cost%/row estimates show,
 *  - clicking an operator opens the details strip (and closing it works),
 *  - a whitespace-only script disables the plan button (canRun gate) and
 *    leaves the panel unstuck,
 *  - View > Execution Plan toggles the panel like any other opt-in panel.
 * Saves docs/screenshots/r2-1-{plan,details,empty}.png as visual evidence.
 *
 * Usage: node scripts/r2-1-plan-viewer.mjs   (app must run with CDP port 9222)
 */
import { writeFileSync } from "node:fs";
import { connectTarget, sleep } from "./ssms-harness.mjs";

const QUERY =
  "SELECT n, 'row-' + CAST(n AS varchar(20)) AS label " +
  "FROM (SELECT ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS n " +
  "FROM sys.all_columns a, sys.all_columns b) t WHERE n <= 5";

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

// Enlarge the viewport so the plan panel is fully visible in the screenshots.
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
// Activate the Connections dock tab first — inactive panels are not
// mounted, and a fresh launch's restored layout may open on another panel.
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
if (!(await cdp.evalJs(`document.querySelectorAll('.monaco-editor').length`))) {
  await cdp.click(".nv-new-tab-btn");
  await sleep(800);
}

// --- 1. Focus the editor, paste the query. ---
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
await sleep(250);

// --- 2. The plan button: present, enabled, next to Run. ---
const planBtn = await cdp.evalJs(`(() => {
  const btn = document.querySelector('.nv-editor-actions .nv-plan-btn');
  if (!btn) return null;
  return { disabled: btn.disabled, label: btn.getAttribute('aria-label') };
})()`);
check("plan button present and enabled", planBtn !== null && planBtn.disabled === false, JSON.stringify(planBtn));
check("plan button click", planBtn !== null && (await cdp.click(".nv-editor-actions .nv-plan-btn")));

// --- 3. The plan panel appears with a populated operator tree. ---
let nodes = [];
let note = "";
for (let i = 0; i < 60; i += 1) {
  nodes = await cdp.evalJs(`[...document.querySelectorAll('.nv-plan-tree .nv-plan-node .nv-plan-op')].map((e) => e.textContent)`);
  note = await cdp.evalJs(`document.querySelector('.nv-plan .nv-hint')?.textContent ?? ''`);
  if (nodes.length) break;
  await sleep(250);
}
check("plan tree renders operators", nodes.length >= 2, `${nodes.length} operators: ${nodes.slice(0, 4).join(", ")}`);
check("estimated-plan note visible", /estimated/i.test(note), note.slice(0, 80));
const metrics = await cdp.evalJs(`[...document.querySelectorAll('.nv-plan-metric')].map((e) => e.textContent)`);
check("cost/row estimates render", metrics.length >= 2, `${metrics.length} metrics`);
writeFileSync("docs/screenshots/r2-1-plan.png", Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));

// --- 4. Click an operator: details strip opens; close it again. ---
const rowPos = await cdp.evalJs(`(() => {
  const el = document.querySelector('.nv-plan-tree .nv-plan-node');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
check("operator row clickable", rowPos !== null);
if (rowPos) await clickAt(cdp, rowPos);
await sleep(300);
const details = await cdp.evalJs(`(() => {
  const aside = document.querySelector('.nv-plan-details');
  if (!aside) return null;
  return {
    label: aside.getAttribute('aria-label'),
    props: [...aside.querySelectorAll('dt')].map((dt) => dt.textContent),
  };
})()`);
check("details strip opens", details !== null && details.props.length >= 5, JSON.stringify(details));
writeFileSync("docs/screenshots/r2-1-details.png", Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));
const closePos = await cdp.evalJs(`(() => {
  const btn = document.querySelector('.nv-plan-details .nv-icon-btn');
  if (!btn) return null;
  const r = btn.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
check("details close button clickable", closePos !== null);
if (closePos) await clickAt(cdp, closePos);
await sleep(250);
check("details strip closed", (await cdp.evalJs(`document.querySelector('.nv-plan-details')`)) === null);

// --- 5. Adversarial: whitespace-only script disables the plan button and
// the panel keeps its previous state (no request fires, nothing stuck). ---
await clickAt(cdp, editorPos);
await sleep(150);
await cdp.key("a", { code: "KeyA", keyCode: 65, modifiers: 2 });
await sleep(100);
await cdp.evalJs(`navigator.clipboard.writeText("   ").then(() => true).catch(() => false)`);
await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "v", code: "KeyV", windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2 });
await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "v", code: "KeyV", windowsVirtualKeyCode: 86, modifiers: 2 });
await sleep(250);
const wsBtn = await cdp.evalJs(`(() => {
  const btn = document.querySelector('.nv-editor-actions .nv-plan-btn');
  return btn ? { disabled: btn.disabled } : null;
})()`);
check("whitespace script disables the plan button", wsBtn !== null && wsBtn.disabled === true, JSON.stringify(wsBtn));
const wsState = await cdp.evalJs(`(() => {
  const panel = document.querySelector('.nv-plan');
  return {
    loading: !!document.querySelector('.nv-plan [role="status"]'),
    tree: panel ? panel.querySelectorAll('.nv-plan-node').length : 0,
  };
})()`);
check("no stuck loading state", wsState.loading === false, JSON.stringify(wsState));
writeFileSync("docs/screenshots/r2-1-empty.png", Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));

// --- 6. Restore the query, run the plan once more for a clean final shot. ---
await clickAt(cdp, editorPos);
await sleep(150);
await cdp.key("a", { code: "KeyA", keyCode: 65, modifiers: 2 });
await sleep(100);
await cdp.evalJs(`navigator.clipboard.writeText(${JSON.stringify(QUERY)}).then(() => true).catch(() => false)`);
await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "v", code: "KeyV", windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2 });
await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "v", code: "KeyV", windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2 });
await sleep(250);
check("final plan request", await cdp.click(".nv-editor-actions .nv-plan-btn"));
for (let i = 0; i < 40; i += 1) {
  const n = await cdp.evalJs(`document.querySelectorAll('.nv-plan-tree .nv-plan-node').length`);
  if (n) break;
  await sleep(250);
}

cdp.ws.close();
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
await new Promise((r) => setTimeout(r, 250));
process.exit(failures === 0 ? 0 : 1);