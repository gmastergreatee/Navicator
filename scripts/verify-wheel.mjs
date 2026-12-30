/** Verify (1) panel A switched tabs, (2) REAL CDP wheel over the dock tab strip
 * scrolls the overflowing strip INVERTED (wheel-down → scrollLeft decreases). */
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

// 1. Panel A's active tab after the earlier real click.
const a = await evalJs(`(() => {
  const p = document.querySelector('.nv-panel[data-panel-id="mirror:main:queryEditor:1"]');
  return { active: p.querySelector('.nv-editor-tab.active')?.textContent.trim(), tabs: Array.from(p.querySelectorAll('.nv-editor-tab')).map(t => t.textContent.trim() + (t.classList.contains('active') ? '*' : '')) };
})()`);
console.log("panel A state:", JSON.stringify(a));

// 2. Force overflow geometry (3 tabs fit natively), then send a REAL wheel.
const strip = await evalJs(`(() => {
  const strip = document.querySelector('.nv-tabstrip');
  if (!strip) return null;
  Object.defineProperty(strip, 'scrollWidth', { value: 400, configurable: true });
  Object.defineProperty(strip, 'clientWidth', { value: 200, configurable: true });
  strip.scrollLeft = 100;
  const r = strip.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
})()`);
if (!strip) { console.log("no tabstrip found"); ws.close(); process.exit(1); }
console.log("strip rect:", JSON.stringify(strip));
await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: strip.x, y: strip.y, deltaX: 0, deltaY: 60 });
await new Promise((res) => setTimeout(res, 250));
const after = await evalJs(`document.querySelector('.nv-tabstrip').scrollLeft`);
console.log("after real wheel deltaY=60 from 100 → scrollLeft:", after, "(expect 40 if inverted)");
ws.close();
