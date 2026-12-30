/** Select the first connection in the tree with a real CDP click. */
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
const pos = await evalJs(`(() => {
  const el = document.querySelector('button.nv-conn-main');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { cx: r.x + r.width / 2, cy: r.y + r.height / 2, text: el.textContent.trim().slice(0, 30), cls: el.className };
})()`);
console.log("target:", JSON.stringify(pos));
if (!pos) { ws.close(); process.exit(1); }
await send("Input.dispatchMouseEvent", { type: "mousePressed", x: pos.cx, y: pos.cy, button: "left", clickCount: 1 });
await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pos.cx, y: pos.cy, button: "left", clickCount: 1 });
await new Promise((res) => setTimeout(res, 1200));
const panels = await evalJs(`Array.from(document.querySelectorAll('.nv-panel')).map(p => ({ id: p.getAttribute('data-panel-id'), ws: !!p.querySelector('.nv-editor-workspace'), tabs: p.querySelectorAll('.nv-editor-tab').length }))`);
console.log("panels:", JSON.stringify(panels));
ws.close();
