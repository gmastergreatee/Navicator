/** Final real-input verification:
 *  (1) real overflow (narrow panel) → real CDP wheel → direction must be INVERTED
 *      for this install (migrated invert=true): scrollLeft 100 → 40.
 *  (2) open Settings via Ctrl+P palette + real click → both toggles' checked
 *      states: scroll=ON(true), invert=CHECKED(true) per the migration rule. */
const list = await (await fetch("http://127.0.0.1:9222/json")).json();
const page = list.find((t) => t.type === "page");
const ws = new WebSocket(`ws://127.0.0.1:9222/devtools/page/${page.id}`);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { res, rej } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) rej(new Error(JSON.stringify(msg.error)));
    else res(msg.result);
  }
};
const send = (method, params = {}) => new Promise((res, rej) => {
  const mid = ++id;
  pending.set(mid, { res, rej });
  ws.send(JSON.stringify({ id: mid, method, params }));
});
const evalJs = async (expression) => {
  const r = await send("Runtime.evaluate", { expression, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? JSON.stringify(r.exceptionDetails));
  return r.result.value;
};
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

// ── Part 1: real overflow + real wheel ─────────────────────────────────────
const setup = await evalJs(`(() => {
  const strip = document.querySelectorAll('.nv-tabstrip')[0];
  const panel = strip.closest('.nv-split-child');
  // SplitPane manages flex/width INLINE and imperatively — clear-to-'' would
  // wipe it and leave a phantom gap until reload, so remember the exact attr.
  panel.__origStyle = panel.getAttribute('style') ?? '';
  panel.style.width = '100px';
  panel.style.minWidth = '100px';
  panel.style.flex = '0 0 100px';
  const r = strip.getBoundingClientRect();
  return { sw: strip.scrollWidth, cw: strip.clientWidth, x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
await sleep(200);
const geo = await evalJs(`(() => {
  const strip = document.querySelectorAll('.nv-tabstrip')[0];
  strip.scrollLeft = 100;
  return { sw: strip.scrollWidth, cw: strip.clientWidth, sl: strip.scrollLeft };
})()`);
console.log("geometry (real overflow expected sw>cw, sl=100):", JSON.stringify(geo));
if (geo.sw <= geo.cw) { console.log("FAIL: no real overflow"); process.exit(1); }
// Wheel DOWN (invert=true → scrollLeft backwards: 100 → 40)
await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: setup.x, y: setup.y, deltaX: 0, deltaY: 60 });
await sleep(250);
const down = await evalJs(`document.querySelectorAll('.nv-tabstrip')[0].scrollLeft`);
console.log("wheel down +60 → expect 40 (inverted):", down);
// Wheel UP (invert=true → forwards: 40 → 100)
await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: setup.x, y: setup.y, deltaX: 0, deltaY: -60 });
await sleep(250);
const up = await evalJs(`document.querySelectorAll('.nv-tabstrip')[0].scrollLeft`);
console.log("wheel up -60 → expect 100 (inverted):", up);
await evalJs(`(() => { const p = document.querySelectorAll('.nv-tabstrip')[0].closest('.nv-split-child'); p.style.cssText = p.__origStyle ?? ''; delete p.__origStyle; })()`);

// ── Part 2: Settings toggles ────────────────────────────────────────────────
const already = await evalJs(`!!Array.from(document.querySelectorAll('button')).find((x) => x.textContent.trim() === 'Open settings')`);
if (!already) {
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "p", code: "KeyP", windowsVirtualKeyCode: 80, nativeVirtualKeyCode: 80, modifiers: 2 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "p", code: "KeyP", windowsVirtualKeyCode: 80, nativeVirtualKeyCode: 80, modifiers: 2 });
  await sleep(400);
}
const btn = await evalJs(`(() => {
  const b = Array.from(document.querySelectorAll('button')).find((x) => x.textContent.trim() === 'Open settings');
  if (!b) return null;
  b.scrollIntoView({ block: 'center' });
  return true;
})()`);
await sleep(250);
const pos = await evalJs(`(() => {
  const b = Array.from(document.querySelectorAll('button')).find((x) => x.textContent.trim() === 'Open settings');
  const r = b.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
console.log("palette 'Open settings' button:", JSON.stringify(pos));
if (!btn) { console.log("FAIL: palette item not found"); process.exit(1); }
await send("Input.dispatchMouseEvent", { type: "mousePressed", x: pos.x, y: pos.y, button: "left", buttons: 1, clickCount: 1 });
await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pos.x, y: pos.y, button: "left", buttons: 0, clickCount: 1 });
await sleep(500);
const diag = await evalJs(`(() => {
  const labels = document.querySelectorAll('label').length;
  const hasText = document.body.textContent.includes('Invert the wheel-scroll direction');
  const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .nv-dialog, .nv-settings, .nv-modal')).map((d) => d.className);
  const paletteOpen = !!document.querySelector('.nv-palette, input.nv-palette-input, .nv-palette-input');
  return { labels, hasText, dialogs, paletteOpen };
})()`);
console.log("post-click diagnostics:", JSON.stringify(diag));
const toggles = await evalJs(`(() => {
  const find = (text) => {
    const el = Array.from(document.querySelectorAll('label')).find((l) => l.textContent.includes(text));
    const input = el?.querySelector('input');
    return input ? { checked: input.checked, disabled: input.disabled } : null;
  };
  return {
    scroll: find('Scroll tab strips with the mouse wheel'),
    invert: find('Invert the wheel-scroll direction'),
  };
})()`);
console.log("settings toggles:", JSON.stringify(toggles));
ws.close();
