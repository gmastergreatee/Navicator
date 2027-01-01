/**
 * R1.8 GUI test: SSMS Tools > Options parity settings — word wrap, auto list
 * completion, grid default identity editing, default output mode. Real OS-level
 * input only (CDP mouse/key/clipboard) — eval reads state. The probe first
 * normalizes to the shipped defaults (idempotent re-runs), then asserts:
 *  - a long line WRAPS in the editor with the default ON setting (multiple
 *    .view-line visual lines),
 *  - toggling "Word wrap" OFF in Settings applies LIVE (single visual line),
 *  - all four controls persist across a full app reload,
 *  - restoring the defaults re-wraps the line again.
 * Saves docs/screenshots/r1-8-{settings,persisted}.png as evidence.
 *
 * Usage: node scripts/r1-8-settings.mjs   (app must run with CDP port 9222)
 */
import { writeFileSync } from "node:fs";
import { connectTarget, sleep } from "./ssms-harness.mjs";

// One very long line: wraps to several visual lines when word wrap is ON.
const LONG =
  "SELECT " +
  Array.from({ length: 40 }, (_, i) => `column_name_${String(i).padStart(3, "0")}`).join(", ") +
  " FROM sys.objects";
const LABELS = {
  wordWrap: "Word wrap",
  auto: "Auto list completion",
  grid: "Allow identity editing by default",
  mode: "Default output mode",
};

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

const clickAt = async (cdp, pos) => {
  if (!pos) return false;
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pos.x, y: pos.y, button: "left", buttons: 1, clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pos.x, y: pos.y, button: "left", buttons: 0, clickCount: 1 });
  return true;
};

/** Center of the first element matching `sel` (optionally filtered by text). */
const findPos = (cdp, sel, text = null) =>
  cdp.evalJs(`(() => {
    const els = [...document.querySelectorAll(${JSON.stringify(sel)})];
    const el = ${text === null ? "els[0]" : `els.find((e) => e.textContent.trim() === ${JSON.stringify(text)})`};
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);

/** Checkbox position for the label with exact text `label` (scroll-settle-safe). */
const checkboxPos = async (cdp, label) => {
  await cdp.evalJs(`(() => {
    const lab = [...document.querySelectorAll('label')]
      .find((e) => e.textContent.trim() === ${JSON.stringify(label)});
    lab?.querySelector('input[type="checkbox"]')?.scrollIntoView({ block: "center", behavior: "instant" });
  })()`);
  await sleep(350);
  return cdp.evalJs(`(() => {
    const lab = [...document.querySelectorAll('label')]
      .find((e) => e.textContent.trim() === ${JSON.stringify(label)});
    const box = lab?.querySelector('input[type="checkbox"]');
    if (!box) return null;
    const r = box.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
};

/** Current checked state of a labelled checkbox (null when absent). */
const checkboxState = (cdp, label) =>
  cdp.evalJs(`(() => {
    const lab = [...document.querySelectorAll('label')]
      .find((e) => e.textContent.trim() === ${JSON.stringify(label)});
    const box = lab?.querySelector('input[type="checkbox"]');
    return box ? box.checked : null;
  })()`);

/** Number of visual lines the editor renders for its content. */
const viewLineCount = (cdp) => cdp.evalJs(`document.querySelectorAll('.view-line').length`);

const pasteInto = async (cdp, pos, text) => {
  await clickAt(cdp, pos);
  await sleep(150);
  await cdp.key("a", { code: "KeyA", keyCode: 65, modifiers: 2 });
  await sleep(100);
  // Await the clipboard write for real (plain evalJs does not await promises).
  await cdp.send("Runtime.evaluate", {
    expression: `navigator.clipboard.writeText(${JSON.stringify(text)})`,
    awaitPromise: true,
  });
  await sleep(150);
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "v", code: "KeyV", windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "v", code: "KeyV", modifiers: 2 });
  await sleep(400);
};

const cdp = await connectTarget();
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
  const connTab = await findPos(cdp, ".nv-tab", "Connections");
  if (connTab) {
    await clickAt(cdp, connTab);
    await sleep(400);
  }
  const connPos = await findPos(cdp, "button.nv-conn-main");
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

/** Open Settings via the command palette; returns true when the dialog is up. */
async function openSettings() {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // Blur whatever has focus (Monaco swallows chords when focused) by
    // clicking the active editor tab — a harmless real click.
    const tab = await findPos(cdp, ".nv-editor-tab");
    if (tab) await clickAt(cdp, tab);
    await sleep(250);
    await cdp.key("k", { code: "KeyK", keyCode: 75, modifiers: 2 }); // Ctrl+K
    await sleep(700);
    const paletteUp = await cdp.evalJs(`!!document.querySelector('.nv-palette')`);
    if (!paletteUp) continue;
    // Filter to "Open settings" with a real paste into the palette input
    // (the unfiltered list buries it under recent items and themes).
    const input = await findPos(cdp, ".nv-palette input");
    if (input === null) continue;
    await clickAt(cdp, input);
    await sleep(150);
    await cdp.key("a", { code: "KeyA", keyCode: 65, modifiers: 2 });
    await cdp.evalJs(`navigator.clipboard.writeText("settings")`);
    await sleep(150);
    await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "v", code: "KeyV", windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "v", code: "KeyV", modifiers: 2 });
    await sleep(400);
    const item = await cdp.evalJs(`(() => {
      const el = [...document.querySelectorAll('button.nv-palette-item')]
        .find((b) => b.textContent.trim() === "Open settings");
      if (!el) return null;
      el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (item === null) {
      const items = await cdp.evalJs(
        `[...document.querySelectorAll('button.nv-palette-item')].slice(0, 12).map((b) => b.textContent.trim())`,
      );
      console.log(`  (palette item not found; first items: ${JSON.stringify(items)})`);
      continue;
    }
    await clickAt(cdp, item);
    await sleep(700);
    if (await cdp.evalJs(`!!document.querySelector('[role="dialog"][aria-label="Settings"]')`)) return true;
  }
  return false;
}

/** Close Settings via its close button. */
async function closeSettings() {
  const btn = await cdp.evalJs(`(() => {
    const dlg = document.querySelector('[role="dialog"][aria-label="Settings"]');
    const btn = dlg?.querySelector('button.nv-icon-btn');
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (btn) {
    await clickAt(cdp, btn);
    await sleep(500);
  }
  return cdp.evalJs(`!document.querySelector('[role="dialog"][aria-label="Settings"]')`);
}

// --- Helpers that recompute positions per call (dialog re-opens invalidate
// stale rects; every scrollIntoView shifts the panel). ---
const modeSelectState = () =>
  cdp.evalJs(`(() => {
    const lab = [...document.querySelectorAll('label')]
      .find((e) => e.textContent.includes(${JSON.stringify(LABELS.mode)}));
    return lab?.querySelector('select')?.value ?? null;
  })()`);
const modeRectNow = async () => {
  await cdp.evalJs(`(() => {
    const lab = [...document.querySelectorAll('label')]
      .find((e) => e.textContent.includes(${JSON.stringify(LABELS.mode)}));
    lab?.querySelector('select')?.scrollIntoView({ block: "center", behavior: "instant" });
  })()`);
  await sleep(350);
  return cdp.evalJs(`(() => {
    const lab = [...document.querySelectorAll('label')]
      .find((e) => e.textContent.includes(${JSON.stringify(LABELS.mode)}));
    const sel = lab?.querySelector('select');
    if (!sel) return null;
    const r = sel.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
};
/** Set the select via type-ahead (option's first letter), real keys. */
const setMode = async (target, letter, keyCode) => {
  const rect = await modeRectNow();
  if (!rect) return false;
  await clickAt(cdp, rect);
  await sleep(250);
  await cdp.key("Escape", { code: "Escape", keyCode: 27 });
  await sleep(200);
  await cdp.key(letter, { text: letter, code: `Key${letter.toUpperCase()}`, keyCode });
  await sleep(350);
  if ((await modeSelectState()) === target) return true;
  // Fallback: open the popup and commit with Arrow + Enter.
  await clickAt(cdp, rect);
  await sleep(250);
  await cdp.key(target === "text" ? "Down" : "Up", { code: target === "text" ? "ArrowDown" : "ArrowUp", keyCode: target === "text" ? 40 : 38 });
  await sleep(200);
  await cdp.key("Enter", { code: "Enter", keyCode: 13 });
  await sleep(300);
  return (await modeSelectState()) === target;
};
/** Click a checkbox only when it differs from `want`; returns final state. */
const ensureCheckbox = async (label, want) => {
  const pos = await checkboxPos(cdp, label);
  if (pos !== null && (await checkboxState(cdp, label)) !== want) {
    await clickAt(cdp, pos);
    await sleep(350);
  }
  return checkboxState(cdp, label);
};

// --- 0. Preflight. ---
check("app ready with an editor tab", await preflight());

// --- 1. Normalize to the shipped defaults so the probe is idempotent. ---
check("settings opens from the palette", await openSettings());
check("normalize: word wrap ON", (await ensureCheckbox(LABELS.wordWrap, true)) === true);
check("normalize: auto list completion ON", (await ensureCheckbox(LABELS.auto, true)) === true);
check("normalize: grid identity default OFF", (await ensureCheckbox(LABELS.grid, false)) === false);
check("normalize: output mode grid", await setMode("grid", "g", 71));
check("settings closes (normalize)", await closeSettings());

// --- 2. Paste a long line; word wrap ON (default) must wrap it. ---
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
await pasteInto(cdp, editorPos, LONG);
let lineCount = await viewLineCount(cdp);
check("long line wraps with word wrap ON (default)", lineCount > 1, `${lineCount} visual lines`);

// --- 3. Open Settings, screenshot the new sections. ---
check("settings reopens", await openSettings());
await cdp.evalJs(`(() => {
  const h = [...document.querySelectorAll('[role="dialog"] h3')].find((e) => e.textContent === "Editor");
  h?.scrollIntoView({ block: "start", behavior: "instant" });
})()`);
await sleep(400);
writeFileSync("docs/screenshots/r1-8-settings.png", Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));

// --- 4. Flip all four controls (real clicks / keys), one at a time so each
// position is computed against the settled dialog layout. ---
const toggleCheckbox = async (label) => {
  const pos = await checkboxPos(cdp, label);
  check(`${label} checkbox rendered`, pos !== null);
  if (pos) await clickAt(cdp, pos);
  await sleep(350);
};
await toggleCheckbox(LABELS.wordWrap);
await toggleCheckbox(LABELS.auto);
await toggleCheckbox(LABELS.grid);
check("output-mode select rendered", (await modeRectNow()) !== null);
check("output mode switched to text", await setMode("text", "t", 84), JSON.stringify({ mode: await modeSelectState() }));

// --- 5. Close; word wrap OFF must apply LIVE to the open editor. ---
check("settings closes", await closeSettings());
await sleep(800);
lineCount = await viewLineCount(cdp);
check("word wrap OFF applies live (single visual line)", lineCount === 1, `${lineCount} visual lines`);

// --- 6. Persistence: full reload, settings must keep the new state. ---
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
check("settings reopens after reload", await openSettings());
const persisted = {
  wordWrap: await checkboxState(cdp, LABELS.wordWrap),
  auto: await checkboxState(cdp, LABELS.auto),
  grid: await checkboxState(cdp, LABELS.grid),
  mode: await modeSelectState(),
};
check("word wrap persisted OFF", persisted.wordWrap === false, JSON.stringify(persisted));
check("auto list completion persisted OFF", persisted.auto === false);
check("grid identity default persisted ON", persisted.grid === true);
check("output mode persisted text", persisted.mode === "text");
await cdp.evalJs(`(() => {
  const h = [...document.querySelectorAll('[role="dialog"] h3')].find((e) => e.textContent === "Editor");
  h?.scrollIntoView({ block: "start", behavior: "instant" });
})()`);
await sleep(400);
writeFileSync("docs/screenshots/r1-8-persisted.png", Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));

// --- 7. Restore the defaults (leave the app as shipped). ---
check("restore: word wrap ON", (await ensureCheckbox(LABELS.wordWrap, true)) === true);
check("restore: auto list completion ON", (await ensureCheckbox(LABELS.auto, true)) === true);
check("restore: grid identity default OFF", (await ensureCheckbox(LABELS.grid, false)) === false);
check("restore: output mode grid", await setMode("grid", "g", 71));
check("settings closes (restore)", await closeSettings());
await sleep(800);
lineCount = await viewLineCount(cdp);
check("word wrap restored: line wraps again", lineCount > 1, `${lineCount} visual lines`);

cdp.ws.close();
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
await new Promise((r) => setTimeout(r, 250));
process.exit(failures === 0 ? 0 : 1);