/**
 * Dump the dock layout tree (splits/panels/sizes) + splitter bar rects so I can
 * resize panels with real drags like a user would.
 */
import { connectTarget } from "./ssms-harness.mjs";

const cdp = await connectTarget();
await cdp.evalJs(`(() => {
  const out = [];
  const walk = (node, depth) => {
    if (!node) return;
    if (node.kind === "split") {
      out.push({ type: "split", id: node.id, depth, dir: node.dir, children: node.children.map((c) => c.id ?? "?") });
      node.children.forEach((c) => walk(c, depth + 1));
    } else if (node.kind === "group") {
      out.push({ type: "group", id: node.id, depth, active: node.active, panels: node.panels });
    } else if (node.kind === "panel") {
      out.push({ type: "panel", id: node.id, depth, title: node.title });
    }
  };
  // The app stores layout in the dock store; reach it via the renderer data attrs.
  const roots = document.querySelectorAll(".nv-split, .nv-panel");
  return { note: "see bars below" };
})()`);

const bars = await cdp.evalJs(`Array.from(document.querySelectorAll(".nv-split-bar")).map(b => {
  const r = b.getBoundingClientRect();
  return { splitId: b.getAttribute("data-split-bar"), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) };
})`);

const panels = await cdp.evalJs(`Array.from(document.querySelectorAll(".nv-panel[data-panel-id]")).map(p => {
  const r = p.getBoundingClientRect();
  return { id: p.getAttribute("data-panel-id"), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
})`);

console.log(JSON.stringify({ bars, panels }, null, 1));
cdp.ws.close();
