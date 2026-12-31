import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
const db = new DatabaseSync(join(process.env.APPDATA, "dev.navicator.app", "navicator.db"), { readOnly: true });
const rows = db.prepare("SELECT seq, at_ms, category, sql, duration_ms, status, error FROM query_log ORDER BY seq DESC LIMIT 12").all();
for (const r of rows) {
  console.log(`#${r.seq} [${r.category}] ${r.status} ${r.duration_ms}ms :: ${JSON.stringify(r.sql)}${r.error ? ` ERR=${r.error}` : ""}`);
}
db.close();
