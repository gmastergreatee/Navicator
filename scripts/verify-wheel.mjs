/** Verify (1) panel A switched tabs, (2) REAL CDP wheel over the dock tab strip
 * scrolls the overflowing strip INVERTED for this install (wheel-down →
 * scrollLeft decreases: 100 → 40 → back to 100 on wheel-up).
 *
 * NOTE: faking scrollWidth/clientWidth via defineProperty does NOT extend
 * Chromium's scrollable area — scrollLeft clamps to the REAL content overflow.
 * So we narrow the dock group (.nv-split-child) to force genuine overflow. */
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

// 1. Panel A's active tab (set by scripts/select-connection.mjs clicks).
const a = await evalJs(`(() => {
  const p = document.querySelector('.nv-panel[data-panel-id="mirror:main:queryEditor:1"]');
  return { active: p.querySelector('.nv-editor-tab.active')?.textContent.trim() };
})()`);
console.log("panel A state:", JSON.stringify(a));

// 2. Narrow the first dock group so the tab strip genuinely overflows.
const setup = await evalJs(`(() => {
  const strip = document.querySelectorAll('.nv-tabstrip')[0];
  const group = strip.closest('.nv-split-child');
  // SplitPane manages flex/width INLINE and imperatively — clear-to-'' would
  // wipe it and leave a phantom gap until reload, so remember the exact attr.
  group.__origStyle = group.getAttribute('style') ?? '';
  group.style.width = '100px';
  group.style.minWidth = '100px';
  group.style.flex = '0 0 100px';
  const r = strip.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
await sleep(200);
const geo = await evalJs(`(() => {
  const strip = document.querySelectorAll('.nv-tabstrip')[0];
  strip.scrollLeft = 100;
  return { sw: strip.scrollWidth, cw: strip.clientWidth, sl: strip.scrollLeft };
})()`);
console.log("geometry (real overflow expected):", JSON.stringify(geo));
if (geo.sw <= geo.cw || geo.sl !== 100) { console.log("FAIL: strip does not genuinely overflow"); ws.close(); process.exit(1); }

// 3. REAL wheel down (invert=true → backwards) then wheel up (forwards).
await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: setup.x, y: setup.y, deltaX: 0, deltaY: 60 });
await sleep(250);
const down = await evalJs(`document.querySelectorAll('.nv-tabstrip')[0].scrollLeft`);
console.log("wheel down +60 → expect 40 (inverted):", down);
await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: setup.x, y: setup.y, deltaX: 0, deltaY: -60 });
await sleep(250);
const up = await evalJs(`document.querySelectorAll('.nv-tabstrip')[0].scrollLeft`);
console.log("wheel up -60 → expect 100 (inverted):", up);
const ok = down === 40 && up === 100;
console.log(ok ? "PASS: wheel scrolls inverted in the real app" : "FAIL: unexpected direction");

// 4. Restore the dock group.
await evalJs(`(() => {
  const g = document.querySelectorAll('.nv-tabstrip')[0].closest('.nv-split-child');
  g.style.cssText = g.__origStyle ?? '';
  delete g.__origStyle;
})()`);
ws.close();
process.exit(ok ? 0 : 1);
