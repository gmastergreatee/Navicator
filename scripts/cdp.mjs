/**
 * Minimal CDP driver: connects to the running Navicator webview (port 9222)
 * and evaluates an expression from a file or --eval. Usage:
 *   node scripts/cdp.mjs --eval "document.title"
 *   node scripts/cdp.mjs --file check.js
 */
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
let expr = "";
if (args[0] === "--eval") expr = args[1];
else if (args[0] === "--file") expr = readFileSync(args[1], "utf8");
else {
  console.error("usage: cdp.mjs --eval <expr> | --file <path>");
  process.exit(1);
}

const list = await (await fetch("http://127.0.0.1:9222/json")).json();
const page = list.find((t) => t.type === "page");
if (!page) throw new Error("no page target");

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

const result = await send("Runtime.evaluate", {
  expression: `(async () => { ${expr} })()`,
  awaitPromise: true,
  returnByValue: true,
});
if (result.exceptionDetails) {
  console.error("EXCEPTION:", result.exceptionDetails.exception?.description ?? JSON.stringify(result.exceptionDetails));
  process.exit(1);
}
console.log(JSON.stringify(result.result.value, null, 2));
ws.close();