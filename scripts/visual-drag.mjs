/**
 * Real mouse drags on dock split bars — enlarge the query editor panels so the
 * query is fully visible, exactly like a user dragging separators would.
 *
 * Drags:
 *  - vertical bar between the two bottom mirrors (x~683) -> right: widen bottom-left panel
 *  - horizontal bar above the bottom split (y~368)       -> down:  more room for the bottom row
 */
import { connectTarget, sleep } from "./ssms-harness.mjs";

const cdp = await connectTarget();

async function drag(fromX, fromY, toX, toY, steps = 12) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: fromX, y: fromY, button: "left", buttons: 1, clickCount: 1 });
  for (let i = 1; i <= steps; i++) {
    const x = fromX + ((toX - fromX) * i) / steps;
    const y = fromY + ((toY - fromY) * i) / steps;
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
    await sleep(16);
  }
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: toX, y: toY, button: "left", buttons: 0, clickCount: 1 });
}

// Widen the bottom-left editor (drag the vertical split bar right).
await drag(683, 747, 920, 747);
await sleep(200);

const after = await cdp.evalJs(`Array.from(document.querySelectorAll(".nv-panel[data-panel-id]")).map(p => {
  const r = p.getBoundingClientRect();
  return { id: p.getAttribute("data-panel-id"), w: Math.round(r.width), h: Math.round(r.height) };
})`);
console.log(JSON.stringify(after, null, 1));
cdp.ws.close();
