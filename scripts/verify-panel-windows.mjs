/**
 * Fix E (E5) — real-shell verification (CDP + real OS input, no eval-only):
 *  (1) real click on a docked panel's "Float panel" button -> a NEW CDP target
 *      (?nv-panel=<id>) appears and renders the PanelWindowHost chrome;
 *  (2) the main window suppresses its in-window floating overlay;
 *  (3) real click on the OS window's "Dock panel back" button -> the target
 *      disappears and the panel is back in the main window's dock tree;
 *  (4) screenshot of the OS panel window saved to docs/screenshots.
 */
import { writeFileSync } from "node:fs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(targetId) {
  const ws = new WebSocket(`ws://127.0.0.1:9222/devtools/page/${targetId}`);
  ws.ready = new Promise((res, rej) => {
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
  return { ws, send };
}

const targets = async () => (await (await fetch("http://127.0.0.1:9222/json")).json()).filter((t) => t.type === "page");
const mainUrl = (list) => list.find((t) => !t.url.includes("nv-panel"));

let fails = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) fails++;
};

const before = await targets();
const main = mainUrl(before);
if (!main) throw new Error("no main window target");
const { send: sendMain } = connect(main.id);
await sendMain.ready;

// ── (1) real click: float a docked panel ─────────────────────────────────────
const btn = await sendMain("Runtime.evaluate", {
  expression: `(() => {
    const b = document.querySelector('.nv-dock .nv-panel-float');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, panel: b.closest('.nv-panel')?.getAttribute('data-panel-id') ?? null };
  })()`,
  returnByValue: true,
});
check("float button found in dock", !!btn.result.value, JSON.stringify(btn.result.value));
if (!btn.result.value) process.exit(1);
const panelId = btn.result.value.panel;
await sendMain("Input.dispatchMouseEvent", { type: "mousePressed", x: btn.result.value.x, y: btn.result.value.y, button: "left", buttons: 1, clickCount: 1 });
await sendMain("Input.dispatchMouseEvent", { type: "mouseReleased", x: btn.result.value.x, y: btn.result.value.y, button: "left", buttons: 0, clickCount: 1 });
await sleep(1200);

// ── (2) the OS window target exists and renders the panel host ──────────────
const after = await targets();
const panelTarget = after.find((t) => t.url.includes("nv-panel"));
check("panel OS window target appeared", !!panelTarget, panelTarget ? panelTarget.url : `targets=${after.length}`);
if (!panelTarget) process.exit(1);
const { send: sendPanel } = connect(panelTarget.id);
await sendPanel.ready;
const host = await sendPanel("Runtime.evaluate", {
  expression: `(() => ({
    chrome: !!document.querySelector('.nv-panel-window'),
    titlebar: document.querySelector('.nv-panel-window-title')?.textContent ?? null,
    body: !!document.querySelector('.nv-panel-window-panel .nv-panel-body'),
    content: document.querySelector('.nv-panel-window-panel')?.textContent?.slice(0, 60) ?? null,
  }))()`,
  returnByValue: true,
});
check("panel window renders PanelWindowHost chrome", host.result.value.chrome === true, JSON.stringify(host.result.value));
check("panel window renders replicated content", host.result.value.body === true);

// ── (3) main window suppresses the in-window overlay ─────────────────────────
const overlay = await sendMain("Runtime.evaluate", {
  expression: `!!document.querySelector('.nv-dock-floating')`,
  returnByValue: true,
});
check("main window has NO in-window floating overlay", overlay.result.value === false);

// ── (4) screenshot of the OS panel window ────────────────────────────────────
const shot = await sendPanel("Page.captureScreenshot", { format: "png" });
writeFileSync("docs/screenshots/panel-os-window.png", Buffer.from(shot.data, "base64"));
console.log("saved docs/screenshots/panel-os-window.png");

// ── (5) real click: dock back from the OS window title bar ───────────────────
const dockBtn = await sendPanel("Runtime.evaluate", {
  expression: `(() => {
    const b = Array.from(document.querySelectorAll('.nv-titlebar-btn')).find((x) => x.getAttribute('aria-label') === 'Dock panel back');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`,
  returnByValue: true,
});
check("dock-back button found in OS window", !!dockBtn.result.value);
if (dockBtn.result.value) {
  await sendPanel("Input.dispatchMouseEvent", { type: "mousePressed", x: dockBtn.result.value.x, y: dockBtn.result.value.y, button: "left", buttons: 1, clickCount: 1 });
  await sendPanel("Input.dispatchMouseEvent", { type: "mouseReleased", x: dockBtn.result.value.x, y: dockBtn.result.value.y, button: "left", buttons: 0, clickCount: 1 });
  await sleep(1200);
}
const afterDock = await targets();
check("panel OS window target gone after dock-back", !afterDock.some((t) => t.url.includes("nv-panel")), `targets=${afterDock.length}`);
const backInDock = await sendMain("Runtime.evaluate", {
  expression: `(() => {
    const el = document.querySelector('.nv-panel[data-panel-id="${panelId}"]');
    return !!el && !document.querySelector('.nv-dock-floating');
  })()`,
  returnByValue: true,
});
check("panel back in the main dock tree", backInDock.result.value === true);

console.log(fails === 0 ? "ALL PASS" : `${fails} FAILURES`);
process.exit(fails === 0 ? 0 : 1);