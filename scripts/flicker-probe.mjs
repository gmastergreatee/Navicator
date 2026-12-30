/**
 * Flicker probe: click a query tab in panel A, watch what mutates in panel B.
 * Real CDP mouse input (not eval clicks), per the user-level testing rule.
 */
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
function send(method, params = {}) {
  return new Promise((res, rej) => {
    const mid = ++id;
    pending.set(mid, { res, rej });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
}
const evalJs = async (expression) => {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? JSON.stringify(r.exceptionDetails));
  return r.result.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1. Locate panels + tabs.
const geo = await evalJs(`(() => {
  const panels = Array.from(document.querySelectorAll('.nv-panel[data-panel-id]'));
  const eds = panels.filter(p => p.querySelector('.nv-editor-workspace'));
  const info = eds.map(p => {
    const r = p.getBoundingClientRect();
    return {
      id: p.getAttribute('data-panel-id'),
      rect: { x: r.x, y: r.y, w: r.width, h: r.height },
      tabs: Array.from(p.querySelectorAll('.nv-editor-tab')).map(t => {
        const tr = t.getBoundingClientRect();
        return { text: t.textContent.trim(), active: t.classList.contains('active'), cx: tr.x + tr.width / 2, cy: tr.y + tr.height / 2 };
      }),
    };
  });
  return info;
})()`);
console.log("PANELS:", JSON.stringify(geo, null, 1));

const a = geo[0]; // click source panel
const b = geo.find((p) => p.id !== a.id); // watched panel
if (!b) throw new Error("need two editor panels");

// 2. Install mutation observer on panel B's workspace + record baseline.
const baseline = await evalJs(`(() => {
  const panel = document.querySelector('.nv-panel[data-panel-id="${b.id}"]');
  const ws = panel.querySelector('.nv-editor-workspace');
  window.__probe = { attrs: [], childList: [], charData: [] };
  const log = window.__probe;
  const obs = new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === 'attributes') log.attrs.push({ target: m.target.className?.baseVal ?? m.target.className, attr: m.attributeName, value: (m.target.getAttribute(m.attributeName) ?? '').slice(0, 60) });
      else if (m.type === 'childList') {
        for (const n of m.addedNodes) log.childList.push({ add: (n.className?.baseVal ?? n.className ?? n.nodeName ?? '').toString().slice(0, 60), parent: (m.target.className ?? m.target.nodeName).toString().slice(0, 40) });
        for (const n of m.removedNodes) log.childList.push({ remove: (n.className?.baseVal ?? n.className ?? n.nodeName ?? '').toString().slice(0, 60), parent: (m.target.className ?? m.target.nodeName).toString().slice(0, 40) });
      } else log.charData.push(String(m.target.data ?? '').slice(0, 40));
    }
  });
  obs.observe(ws, { attributes: true, attributeFilter: ['class', 'style'], subtree: true, childList: true, characterData: true });
  window.__probeObs = obs;
  const activeTab = panel.querySelector('.nv-editor-tab.active')?.textContent.trim();
  const editorText = panel.querySelector('.nv-sql-editor')?.textContent.slice(0, 120);
  const viewLinesCount = panel.querySelectorAll('.nv-sql-editor .view-line').length;
  return { activeTab, editorText, viewLinesCount };
})()`);
console.log("BASELINE (panel B):", JSON.stringify(baseline, null, 1));

// 3. Real CDP click on a DIFFERENT tab in panel A.
const target = a.tabs.find((t) => !t.active) ?? a.tabs[0];
console.log(`CLICK: panel ${a.id} tab "${target.text}" at (${target.cx}, ${target.cy})`);
await send("Input.dispatchMouseEvent", { type: "mousePressed", x: target.cx, y: target.cy, button: "left", clickCount: 1 });
await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: target.cx, y: target.cy, button: "left", clickCount: 1 });
await sleep(700);

// 4. Read the probe log + new state.
const after = await evalJs(`(() => {
  const panel = document.querySelector('.nv-panel[data-panel-id="${b.id}"]');
  const activeTab = panel.querySelector('.nv-editor-tab.active')?.textContent.trim();
  const editorText = panel.querySelector('.nv-sql-editor')?.textContent.slice(0, 120);
  const viewLinesCount = panel.querySelectorAll('.nv-sql-editor .view-line').length;
  const log = window.__probe;
  window.__probeObs.disconnect();
  return { activeTab, editorText, viewLinesCount, attrCount: log.attrs.length, childCount: log.childList.length, charCount: log.charData.length,
    attrsSample: log.attrs.slice(0, 20), childSample: log.childList.slice(0, 20) };
})()`);
console.log("AFTER (panel B):", JSON.stringify(after, null, 1));
ws.close();