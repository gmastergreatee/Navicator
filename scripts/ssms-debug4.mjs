import { connectTarget } from "./ssms-harness.mjs";
const cdp = await connectTarget();
const info = await cdp.evalJs(`(() => {
  const tabs = Array.from(document.querySelectorAll('.nv-tab')).map((t, i) => {
    const r = t.getBoundingClientRect();
    let anc = [];
    let el = t;
    while (el && anc.length < 6) { el = el.parentElement; if (el) anc.push(el.className.split(' ')[0] + (el.getAttribute('data-panel-id') ? '#' + el.getAttribute('data-panel-id') : '')); }
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return { i, text: t.textContent.trim(), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), anc: anc.join('<'), hitIsSelf: hit === t || t.contains(hit) };
  });
  return tabs;
})()`);
console.log(JSON.stringify(info, null, 1));
cdp.ws.close();
