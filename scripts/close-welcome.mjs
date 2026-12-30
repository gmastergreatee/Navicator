/** Close the welcome dialog with a real CDP click on its close button. */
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
const r = await send("Runtime.evaluate", {
  expression: `(() => {
    const dlg = document.querySelector('[role="dialog"][aria-label="Welcome"]');
    const btn = dlg?.querySelector('button[aria-label*="lose"], .nv-icon-btn');
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
  })()`,
  returnByValue: true,
});
if (!r.result.value) { console.log("no close button found"); ws.close(); process.exit(1); }
const { cx, cy } = r.result.value;
await send("Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: "left", clickCount: 1 });
await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: cx, y: cy, button: "left", clickCount: 1 });
await new Promise((res) => setTimeout(res, 600));
const after = await send("Runtime.evaluate", {
  expression: `!!document.querySelector('.welcome-card')`,
  returnByValue: true,
});
console.log("welcome still open:", after.result.value);
ws.close();
