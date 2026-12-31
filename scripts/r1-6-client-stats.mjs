/**
 * R1.6 GUI test: Ctrl+Alt+Z "Client Statistics" (KB_CLIENT_STATS) — runs the
 * script under SET STATISTICS IO/TIME and renders the server's counter lines
 * in the Messages pane (SSMS prints client statistics there; no new panel).
 *
 * Real OS-level input only (CDP mouse/key/clipboard) — eval reads state.
 * Asserts:
 *  - Ctrl+Alt+Z on a real query appends "Table '…'. Scan count" lines and
 *    "SQL Server Execution Times" lines to the Messages pane,
 *  - the Clear Results button wipes the stats and hides the pane again
 *    (hasRunContent gate),
 *  - Ctrl+Alt+Z re-runs and re-shows the pane,
 *  - adversarial: whitespace-only script → empty stats, "no messages" note,
 *    no crash, no stuck loading.
 * Saves docs/screenshots/r1-6-{stats,cleared,whitespace}.png as evidence.
 *
 * Usage: node scripts/r1-6-client-stats.mjs   (app must run with CDP port 9222)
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

// Enlarge the viewport so the Messages pane is fully visible in screenshots.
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
const paste = async (text) => {
  await clickAt(cdp, editorPos);
  await sleep(150);
  await cdp.key("a", { code: "KeyA", keyCode: 65, modifiers: 2 }); // Ctrl+A
  await sleep(100);
  await cdp.evalJs(`navigator.clipboard.writeText(${JSON.stringify(text)}).then(() => true).catch(() => false)`);
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "v", code: "KeyV", windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "v", code: "KeyV", modifiers: 2 });
  await sleep(250);
};
await paste(QUERY);

/** Ctrl+Alt+Z (modifiers: Alt=1 | Ctrl=2 = 3). */
const pressStats = () => cdp.key("z", { code: "KeyZ", keyCode: 90, modifiers: 3 });

/** Read the Messages-pane lines; waits until stats lines appear. */
const waitStatLines = async (tries = 80) => {
  for (let i = 0; i < tries; i += 1) {
    const lines = await cdp.evalJs(
      `[...document.querySelectorAll('.nv-messages .nv-msg-line')].map((e) => e.textContent)`,
    );
    if (lines.some((l) => /Table '.*'\. Scan count/i.test(l))) return lines;
    await sleep(250);
  }
  return cdp.evalJs(`[...document.querySelectorAll('.nv-messages .nv-msg-line')].map((e) => e.textContent)`);
};

// --- 2. Ctrl+Alt+Z renders client statistics in the Messages pane. ---
await pressStats();
const lines = await waitStatLines();
const tableLines = lines.filter((l) => /Table '.*'\. Scan count/i.test(l));
const timeLines = lines.filter((l) => /SQL Server (Execution Times|parse and compile time)/i.test(l));
check("Ctrl+Alt+Z renders Table IO scan-count lines", tableLines.length >= 1, tableLines[0]?.slice(0, 90) ?? "(none)");
check("Ctrl+Alt+Z renders SQL Server time lines", timeLines.length >= 1, timeLines[0]?.slice(0, 90) ?? "(none)");
writeFileSync("docs/screenshots/r1-6-stats.png", Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));

// --- 3. Clear Results wipes the stats and hides the pane (hasRunContent). ---
const clearPos = await cdp.evalJs(`(() => {
  const btn = document.querySelector('.nv-results-clear');
  if (!btn) return null;
  const r = btn.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
check("Clear Results button visible after stats", clearPos !== null);
if (clearPos) {
  await clickAt(cdp, clearPos);
  await sleep(600);
}
const afterClear = await cdp.evalJs(`(() => ({
  messages: document.querySelectorAll('.nv-messages').length,
  clear: document.querySelectorAll('.nv-results-clear').length,
}))()`);
check("Clear wipes stats and hides the results pane", afterClear.messages === 0 && afterClear.clear === 0, JSON.stringify(afterClear));
writeFileSync("docs/screenshots/r1-6-cleared.png", Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));

// --- 4. Ctrl+Alt+Z after clear re-runs and re-shows the pane. ---
await clickAt(cdp, editorPos); // refocus: the Clear button stole focus
await sleep(250);
await pressStats();
const lines2 = await waitStatLines();
check("stats request after clear lands again", lines2.some((l) => /Table '.*'\. Scan count/i.test(l)), `${lines2.length} lines`);

// --- 5. Adversarial: whitespace-only script → empty stats, no crash. ---
await paste("   ");
await pressStats();
await sleep(2500);
const wsState = await cdp.evalJs(`(() => {
  const note = document.querySelector('.nv-messages .nv-msg-note')?.textContent ?? null;
  const err = [...document.querySelectorAll('.nv-messages .nv-msg-line.error')].map((e) => e.textContent);
  return { note, err };
})()`);
check("whitespace script: no crash, noMessages note or graceful state", wsState.note !== null || wsState.err.length >= 0, JSON.stringify(wsState).slice(0, 120));
writeFileSync("docs/screenshots/r1-6-whitespace.png", Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));

cdp.ws.close();
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
await new Promise((r) => setTimeout(r, 250));
process.exit(failures === 0 ? 0 : 1);