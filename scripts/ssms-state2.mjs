import { connectTarget } from "./ssms-harness.mjs";
const cdp = await connectTarget();
const info = await cdp.evalJs(`(() => {
  const p = document.querySelector('.nv-panel[data-panel-id="mirror:mirror:main:queryEditor:1:2"]');
  if (!p) return { err: "no panel" };
  const r = p.getBoundingClientRect();
  return {
    rect: { x: r.x, y: r.y, w: r.width, h: r.height },
    text: p.innerText.slice(0, 400),
    html: p.innerHTML.slice(0, 600),
  };
})()`);
console.log(JSON.stringify(info, null, 1));
cdp.ws.close();
