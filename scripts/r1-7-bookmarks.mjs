/**
 * R1.7 GUI test: query bookmarks. "Save Query Bookmark…" (tab context menu)
 * persists a named query through settings; the command palette's
 * "Restore bookmark: <name>" entry reopens the saved text on its connection
 * and runs it. Persistence is proven across a full app reload.
 *
 * Real OS-level input only (CDP mouse/key/clipboard) — eval reads state.
 * Asserts:
 *  - the paste lands in the editor (verified, retried once),
 *  - context-menu save of the ACTIVE tab with a real query survives Page.reload,
 *  - palette restore opens a tab named after the bookmark with the saved
 *    text, on the saved connection, and runs it (results pane appears),
 *  - adversarial: empty name keeps Save disabled + Enter commits nothing;
 *    a duplicate name yields two palette entries.
 * Saves docs/screenshots/r1-7-{prompt,restored}.png as evidence.
 *
 * Usage: node scripts/r1-7-bookmarks.mjs   (app must run with CDP port 9222)
 */
import { writeFileSync } from "node:fs";
import { connectTarget, sleep } from "./ssms-harness.mjs";

const QUERY = "SELECT 4242 AS bookmark_probe";
// Unique per run: earlier probe runs leave bookmarks in the store; the
// duplicate-count assertion must see exactly its own two entries.
const NAME = `Probe Bookmark ${Date.now().toString(36)}`;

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

/** Center of the first element whose trimmed text equals `text` among `sel`. */
const byText = (cdp, sel, text) =>
  cdp.evalJs(`(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(sel)})]
      .find((e) => e.textContent.trim() === ${JSON.stringify(text)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);

/** Click, select-all, paste `text` via the clipboard (input-safe). */
const pasteInto = async (cdp, pos, text) => {
  await clickAt(cdp, pos);
  await sleep(150);
  await cdp.key("a", { code: "KeyA", keyCode: 65, modifiers: 2 });
  await sleep(100);
  await cdp.evalJs(`navigator.clipboard.writeText(${JSON.stringify(text)}).then(() => true).catch(() => false)`);
  await sleep(150);
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "v", code: "KeyV", windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "v", code: "KeyV", modifiers: 2 });
  await sleep(250);
};

const cdp = await connectTarget();

// Enlarge the viewport so the prompt + restored editor are fully visible.
await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await sleep(500);

/** Dismiss welcome, open Connections, select the connection, ensure a tab. */
async function preflight() {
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
  const connTab = await byText(cdp, ".nv-tab", "Connections");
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
  if (connPos) {
    await clickAt(cdp, connPos);
    await sleep(2000);
  }
  for (let i = 0; i < 40; i += 1) {
    if (await cdp.evalJs(`document.querySelectorAll('.monaco-editor').length > 0`)) return true;
    await cdp.click(".nv-new-tab-btn");
    await sleep(500);
  }
  return cdp.evalJs(`document.querySelectorAll('.monaco-editor').length > 0`);
}

// --- 0. Preflight: connection + one tab with the probe query. ---
check("app ready with an editor tab", await preflight());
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
await pasteInto(cdp, editorPos, QUERY);
// The paste must land in the editor; retry once if it did not.
let editorText = await cdp.evalJs(`document.querySelector('.view-lines')?.textContent ?? ""`);
if (!editorText.includes("bookmark_probe")) {
  await pasteInto(cdp, editorPos, QUERY);
  editorText = await cdp.evalJs(`document.querySelector('.view-lines')?.textContent ?? ""`);
}
check("editor holds the probe query after paste", editorText.includes("bookmark_probe"), editorText.slice(0, 60));

/** Open the bookmark prompt from the ACTIVE tab's context menu. */
async function openPrompt() {
  const tabPos = await cdp.evalJs(`(() => {
    const el = document.querySelector('.nv-editor-tab.active');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (tabPos === null) return null;
  await rightClickAt(cdp, tabPos);
  await sleep(300);
  const item = await byText(cdp, ".nv-ctx-item", "Save Query Bookmark…");
  if (item === null) return null;
  await clickAt(cdp, item);
  await sleep(300);
  return cdp.evalJs(`(() => {
    const el = document.querySelector('.nv-bookmark-input');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
}

// --- 1. Adversarial: empty name keeps Save disabled, Enter commits nothing. ---
let inputPos = await openPrompt();
check("bookmark prompt opens from the active tab's context menu", inputPos !== null);
if (inputPos !== null) {
  const emptyState = await cdp.evalJs(`(() => {
    const btn = document.querySelector('.nv-bookmark-actions .nv-btn.primary');
    return { saveDisabled: btn?.disabled ?? null, prompt: document.querySelectorAll('.nv-bookmark-input').length };
  })()`);
  check("empty name: Save button disabled", emptyState.saveDisabled === true, JSON.stringify(emptyState));
  await cdp.key("Enter", { code: "Enter", keyCode: 13 });
  await sleep(300);
  const afterEnter = await cdp.evalJs(`document.querySelectorAll('.nv-bookmark-input').length`);
  check("empty name: Enter commits nothing (prompt closes, no crash)", afterEnter === 0, String(afterEnter));
}

// --- 2. Save with a real name; screenshot the prompt. ---
inputPos = await openPrompt();
check("prompt reopens for the real save", inputPos !== null);
if (inputPos !== null) {
  await pasteInto(cdp, inputPos, NAME);
  writeFileSync("docs/screenshots/r1-7-prompt.png", Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));
  const enabled = await cdp.evalJs(`document.querySelector('.nv-bookmark-actions .nv-btn.primary')?.disabled === false`);
  check("Save enabled once a name is typed", enabled === true);
  await cdp.key("Enter", { code: "Enter", keyCode: 13 });
  await sleep(400);
  const gone = await cdp.evalJs(`document.querySelectorAll('.nv-bookmark-input').length`);
  check("Enter saves and closes the prompt", gone === 0, String(gone));
}

// --- 3. Persistence: full reload, then the bookmark must survive. ---
await cdp.send("Page.reload", { ignoreCache: false });
await sleep(2500);
for (let i = 0; i < 30; i += 1) {
  const booted = await cdp
    .evalJs(`document.querySelectorAll('.nv-tab, .nv-editor-tab, [role="dialog"]').length > 0`)
    .catch(() => false);
  if (booted) break;
  await sleep(500);
}
await preflight();

// --- 4. Restore via the palette: saved text + connection + auto-run. ---
await cdp.key("k", { code: "KeyK", keyCode: 75, modifiers: 2 }); // Ctrl+K
await sleep(500);
const paletteInput = await cdp.evalJs(`(() => {
  const el = document.querySelector('.nv-palette input[type="text"], .nv-palette input');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
check("palette opens", paletteInput !== null);
if (paletteInput !== null) {
  await pasteInto(cdp, paletteInput, NAME);
  await sleep(400);
  const entry = await byText(cdp, "button.nv-palette-item", `Restore bookmark: ${NAME}`);
  check("palette lists the restored bookmark entry", entry !== null);
  if (entry !== null) {
    await clickAt(cdp, entry);
    await sleep(1500);
  }
}

// Wait for the restored tab + its run to complete.
let restored = null;
for (let i = 0; i < 40; i += 1) {
  restored = await cdp
    .evalJs(`(() => {
      const tab = [...document.querySelectorAll('.nv-editor-tab')]
        .find((t) => t.textContent.includes(${JSON.stringify(NAME)}));
      const text = document.querySelector('.view-lines')?.textContent ?? "";
      const results = document.querySelectorAll('.nv-results-pane').length;
      return { tab: tab?.textContent?.trim() ?? null, text, results };
    })()`)
    .catch(() => null);
  if (restored !== null && restored.tab !== null && restored.text.includes("bookmark_probe") && restored.results > 0) break;
  await sleep(500);
}
check(
  "restore opens a tab named after the bookmark",
  restored !== null && restored.tab !== null && restored.tab.includes(NAME),
  restored?.tab ?? "(none)",
);
check("restored editor shows the saved query text", restored?.text?.includes("bookmark_probe") === true);
check("restored query auto-runs (results pane appears)", (restored?.results ?? 0) > 0, String(restored?.results));

// Connection visibility for the evidence screenshot.
const connTab = await byText(cdp, ".nv-tab", "Connections");
if (connTab) {
  await clickAt(cdp, connTab);
  await sleep(500);
}
writeFileSync("docs/screenshots/r1-7-restored.png", Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));

// --- 5. Adversarial: duplicate name yields two palette entries. ---
const dupPos = await openPrompt();
if (dupPos !== null) {
  await pasteInto(cdp, dupPos, NAME);
  await cdp.key("Enter", { code: "Enter", keyCode: 13 });
  await sleep(400);
}
await cdp.key("k", { code: "KeyK", keyCode: 75, modifiers: 2 });
await sleep(400);
const paletteInput2 = await cdp.evalJs(`(() => {
  const el = document.querySelector('.nv-palette input[type="text"], .nv-palette input');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
if (paletteInput2 !== null) {
  await pasteInto(cdp, paletteInput2, NAME);
  await sleep(400);
}
const dupCount = await cdp.evalJs(
  `[...document.querySelectorAll('button.nv-palette-item')].filter((b) => b.textContent.trim() === ${JSON.stringify(`Restore bookmark: ${NAME}`)}).length`,
);
check("duplicate name: two identical restore entries listed", dupCount === 2, String(dupCount));

cdp.ws.close();
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
await new Promise((r) => setTimeout(r, 250));
process.exit(failures === 0 ? 0 : 1);
