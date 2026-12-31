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

// Ctrl+A + insertText
await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 });
await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 });
await cdp.send("Input.insertText", { text: "SELECT 'batch1' AS b;\nGO\nSELECT 'batch2' AS b;" });
await sleep(300);

const info = await cdp.evalJs(`(() => {
  const ed = document.querySelector('.nv-editor-workspace .monaco-editor');
  const cursor = ed?.querySelector('.cursor');
  const lines = Array.from(ed?.querySelectorAll('.view-line') ?? []);
  const lineH = lines.length ? lines[0].getBoundingClientRect().height : 0;
  const text = lines.map(l => l.textContent).join('\\n');
  return {
    cursorTop: cursor ? cursor.getBoundingClientRect().top : null,
    edTop: ed ? ed.getBoundingClientRect().top : null,
    lineH,
    lineCount: lines.length,
    text,
  };
})()`);
console.log(JSON.stringify(info, null, 1));
if (info.cursorTop !== null && info.lineH > 0) {
  const rel = info.cursorTop - info.edTop;
  console.log("approx caret line:", Math.round(rel / info.lineH) + 1);
}
cdp.ws.close();