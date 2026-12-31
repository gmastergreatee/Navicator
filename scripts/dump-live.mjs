/** Dump elements containing a text match with their class/rect, plus panel list. */
import { connectTarget } from "./ssms-harness.mjs";
const cdp = await connectTarget();
const dump = await cdp.evalJs(`(() => {
  const out = [];
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
  let n;
  while ((n = walk.nextNode())) {
    if (n.children.length === 0 && n.textContent.includes("LiveDb")) {
      const r = n.getBoundingClientRect();
      out.push({ tag: n.tagName, cls: n.className.toString().slice(0, 60), text: n.textContent.trim().slice(0, 40), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) });
    }
  }
  return {
    matches: out,
    panels: Array.from(document.querySelectorAll('[class*="panel"]')).slice(0, 20).map(p => p.className.toString().slice(0, 50)),
    dockPanels: Array.from(document.querySelectorAll('.nv-dock-panel')).map(p => p.dataset.panelId ?? p.getAttribute('data-panel-id') ?? '?'),
    bodyClasses: document.body.className,
  };
})()`);
console.log(JSON.stringify(dump, null, 1));
cdp.ws.close();
