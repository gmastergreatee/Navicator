/** Simplify the dock layout like a real user: keep ONE query editor +
 *  connections; close the extra editor mirrors and the node inspector.
 *  Then maximize the editor area and screenshot. */
import { connectTarget, sleep } from "./ssms-harness.mjs";

const cdp = await connectTarget();

// 1) Click the close buttons of every panel we don't need, twice (some panels
//    may need confirming). Real clicks, not store calls.
async function clickClose(panelId) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await cdp.evalJs(`(() => {
      const p = document.querySelector('.nv-panel[data-panel-id="${panelId}"] .nv-panel-close');
      if (!p) return null;
      const b = p.getBoundingClientRect();
      return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
    })()`);
    if (!r) return false;
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: r.x, y: r.y, button: "left", buttons: 1, clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: r.x, y: r.y, button: "left", buttons: 0, clickCount: 1 });
    await sleep(250);
    return true;
  }
  return false;
}

for (const id of ["mirror:mirror:main:queryEditor:1:2", "mirror:mirror:mirror:main:queryEditor:1:2:1", "mirror:mirror:main:inspector:1:3"]) {
  console.log(id, await clickClose(id));
}

// 2) Maximize the remaining editor: drag the root split bar left so the
//    connections column narrows and the editor gets the whole width.
const bars = await cdp.evalJs(`Array.from(document.querySelectorAll(".nv-split-bar")).map(b => {
  const r = b.getBoundingClientRect();
  return { splitId: b.getAttribute("data-split-bar"), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
})`);
console.log(JSON.stringify(bars, null, 1));
for (const b of bars) {
  if (b.splitId === "s:root") {
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: b.x, y: b.y, button: "left", buttons: 1, clickCount: 1 });
    for (let i = 1; i <= 12; i++) {
      const x = b.x + ((170 - b.x) * i) / 12;
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: b.y, button: "left", buttons: 1 });
      await sleep(16);
    }
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 170, y: b.y, button: "left", buttons: 0, clickCount: 1 });
    await sleep(250);
  }
}

// 3) Report final layout.
const after = await cdp.evalJs(`Array.from(document.querySelectorAll(".nv-panel[data-panel-id]")).map(p => {
  const r = p.getBoundingClientRect();
  return { id: p.getAttribute("data-panel-id"), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
})`);
console.log(JSON.stringify(after, null, 1));
cdp.ws.close();