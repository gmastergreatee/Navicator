import { connectTarget, sleep } from "./ssms-harness.mjs";
const cdp = await connectTarget();

// focus the biggest editor box
const cands = await cdp.evalJs(`(() =>
  Array.from(document.querySelectorAll('.nv-editor-workspace .monaco-editor'))
    .map((el) => { const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + Math.min(r.height / 2, 60), area: r.width * r.height }; })
    .filter((o) => o.area > 8000)
    .sort((a, b) => b.area - a.area))()`);
for (const c of cands) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: c.x, y: c.y, button: "left", buttons: 1, clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: c.x, y: c.y, button: "left", buttons: 0, clickCount: 1 });
  await sleep(150);
  if (await cdp.evalJs(`!!document.activeElement?.closest('.monaco-editor')`)) break;
}

await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 });
await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 });
await cdp.send("Input.insertText", { text: "SELECT 'batch1' AS b;\nGO\nSELECT 'batch2' AS b;" });
await sleep(300);

// ask Monaco itself (model-level) for the truth
const info = await cdp.evalJs(`(() => {
  const models = window.monaco?.editor?.getModels?.() ?? [];
  const m = models[models.length - 1];
  if (!m) return { err: "no model" };
  const pos = m.getPosition?.();
  const sels = m.getSelections?.() ?? [];
  return {
    lineCount: m.getLineCount(),
    value: JSON.stringify(m.getValue()),
    position: pos,
    selections: sels.map(s => ({ start: { ln: s.startLineNumber, col: s.startColumn }, end: { ln: s.endLineNumber, col: s.endColumn } })),
  };
})()`);
console.log(JSON.stringify(info, null, 1));
cdp.ws.close();
