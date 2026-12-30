/** Debug: what does a REAL CDP wheel event carry at the tab strip? */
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
const count = await evalJs(`document.querySelectorAll('.nv-tabstrip').length`);
console.log("tabstrips:", count);
const setup = await evalJs(`(() => {
  const strip = document.querySelector('.nv-tabstrip');
  Object.defineProperty(strip, 'scrollWidth', { value: 400, configurable: true });
  Object.defineProperty(strip, 'clientWidth', { value: 200, configurable: true });
  strip.scrollLeft = 100;
  strip.__seen = [];
  strip.addEventListener('wheel', (e) => strip.__seen.push({ dy: e.deltaY, dm: e.deltaMode, prevented: e.defaultPrevented }), true);
  const r = strip.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: setup.x, y: setup.y, deltaX: 0, deltaY: 60 });
await new Promise((res) => setTimeout(res, 300));
const res = await evalJs(`JSON.stringify({ seen: document.querySelector('.nv-tabstrip').__seen, scrollLeft: document.querySelector('.nv-tabstrip').scrollLeft })`);
console.log(res);
ws.close();
