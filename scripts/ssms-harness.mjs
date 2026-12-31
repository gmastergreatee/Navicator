/**
 * SSMS-migration exercise — shared CDP harness.
 *
 * Drives the running Navicator shell (release build, --remote-debugging-port=9222)
 * with REAL OS-level input (Input.dispatchMouseEvent / Input.dispatchKeyEvent),
 * never eval-only: eval is used solely to READ state, every interaction is a
 * real click/keystroke. One module per phase keeps scripts short.
 */

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function connectTarget(match = (t) => t.type === "page" && !t.url.includes("nv-panel")) {
  const list = await (await fetch("http://127.0.0.1:9222/json")).json();
  const page = list.find(match);
  if (!page) throw new Error("no CDP target matched");
  const ws = new WebSocket(`ws://127.0.0.1:9222/devtools/page/${page.id}`);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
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
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const mid = ++id;
      pending.set(mid, { res, rej });
      ws.send(JSON.stringify({ id: mid, method, params }));
    });
  const evalJs = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  /** Real left click at the center of the first element matching `selector`. */
  const click = async (selector, { index = 0, timeoutMs = 5000 } = {}) => {
    const t0 = Date.now();
    for (;;) {
      const pos = await evalJs(`(() => {
        const els = document.querySelectorAll(${JSON.stringify(selector)});
        const el = els[${index}];
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })()`);
      if (pos) {
        await send("Input.dispatchMouseEvent", { type: "mousePressed", x: pos.x, y: pos.y, button: "left", buttons: 1, clickCount: 1 });
        await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pos.x, y: pos.y, button: "left", buttons: 0, clickCount: 1 });
        return true;
      }
      if (Date.now() - t0 > timeoutMs) return false;
      await sleep(150);
    }
  };
  /** Real key press (single character or named key). */
  const key = async (key, { text, code, keyCode, modifiers = 0 } = {}) => {
    const base = { modifiers, key, code: code ?? key, windowsVirtualKeyCode: keyCode ?? 0, nativeVirtualKeyCode: keyCode ?? 0 };
    await send("Input.dispatchKeyEvent", { type: text != null ? "keyDown" : "keyDown", ...base, text: text ?? undefined });
    if (text != null) await send("Input.dispatchKeyEvent", { type: "char", ...base, text });
    await send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  };
  /** Type text into the focused editor via real key events (Monaco-safe). */
  const typeText = async (text) => {
    for (const ch of text) {
      await send("Input.dispatchKeyEvent", { type: "keyDown", key: ch, text: ch });
      await send("Input.dispatchKeyEvent", { type: "char", key: ch, text: ch });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: ch });
    }
  };
  return { ws, send, evalJs, click, key, typeText };
}
