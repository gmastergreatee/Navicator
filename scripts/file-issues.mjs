/**
 * File the v1.1 roadmap as GitHub issues (one per roadmap item + one tracking
 * issue per milestone). Idempotent: skips titles that already exist.
 * Usage: node scripts/file-issues.mjs [--dry-run]
 */
import { execSync } from "node:child_process";

const REPO = "gmastergreatee/Navicator";
const DRY = process.argv.includes("--dry-run");

const token = (() => {
  const out = execSync("git credential fill", { input: "protocol=https\nhost=github.com\n\n", encoding: "utf8" });
  const line = out.split(/\r?\n/).find((l) => l.startsWith("password="));
  if (!line) throw new Error("no github credential");
  return line.slice("password=".length);
})();

const headers = {
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "User-Agent": "navicator",
  "Content-Type": "application/json",
};

const api = async (path, init = {}) => {
  const r = await fetch(`https://api.github.com${path}`, { ...init, headers });
  if (!r.ok) throw new Error(`${init.method ?? "GET"} ${path} -> ${r.status} ${await r.text()}`);
  return r.json();
};

// [id, title, ssms reference, reuse, milestone index]
const ITEMS = [
  ["R1.1", "IntelliSense upgrade: schema-qualified completion from live metadata", "Editor IntelliSense", "P"],
  ["R1.2", "Local code analysis: in-editor syntax/type squiggles with quick-fixes", "SQL code analysis", "P"],
  ["R1.3", "Template Explorer: browsable query templates with user folder", "Template Explorer", "R"],
  ["R1.4", "Results to Text / Results to File output modes", "Results to Grid/Text/File", "R"],
  ["R1.5", "Ctrl+M / Ctrl+L: include & estimate execution plan hotkeys", "Ctrl+M / Ctrl+L", "M source, R viewer"],
  ["R1.6", "Ctrl+Alt+Z client statistics: IO/time counters for last batch", "Ctrl+Alt+Z", "M"],
  ["R1.7", "Query bookmarks: named save/restore of query + connection + results state", "Query Bookmarks", "R"],
  ["R1.8", "Tools > Options parity dialog with reset-to-default", "Tools > Options", "R"],
  ["R1.9", "MARS: concurrent batches per connection", "Multiple Active Result Sets", "M"],
  ["R2.1", "Graphical execution-plan viewer (tree + graph, cost/row metrics)", "Execution Plans", "P"],
  ["R2.2", "Live query statistics: stream actual rows during execution", "Live Query Statistics", "M"],
  ["R2.3", "Plan baselines & comparison with regression flags", "Plan comparison", "R"],
  ["R2.4", "Query Store UI: top queries, forced plans, regressed queries", "Query Store", "M"],
  ["R2.5", "Index management: usage stats, create/edit/drop, rebuild/reorganize", "Indexes node", "P"],
  ["R2.6", "Statistics management: list/update/stats-info per column", "Statistics node", "P"],
  ["R2.7", "Database tuning advisor: missing-index + apply-suggestion workflow", "Database Optimization / DTA", "P"],
  ["R2.8", "Active session monitor: sp_whoisactive-style list, kill, filter", "Activity Monitor / sp_whoisactive", "P"],
  ["R2.9", "SET STATISTICS IO/TIME capture and display", "SET STATISTICS", "M"],
  ["R2.10", "Slow-query history: top-N by duration with drill-down to plan", "Recent Expensive Queries", "M"],
  ["R3.1", "Registered-server groups with per-group credentials and batch connect", "Registered Servers", "R"],
  ["R3.2", "Object Explorer Details (F7): tabular view of tree node contents", "Object Explorer Details", "R"],
  ["R3.3", "Tree search & filter + favorites across subtrees", "Find in Object Explorer", "R"],
  ["R3.4", "Multi-server queries with per-server result tabs", "MultiServer Query", "R"],
  ["R3.5", "Server properties dialog", "Server Properties", "M"],
  ["R3.6", "Dedicated Administrator Connection for hung servers", "DAC", "M"],
  ["R3.7", "Object context-menu parity: Select/Edit Top N, Script, Drop", "Context menus", "R"],
  ["R4.1", "Generate Scripts wizard with option set", "Generate Scripts", "P"],
  ["R4.2", "Import/Export wizard parity beyond CSV", "Import/Export Flat File Wizard", "P"],
  ["R4.3", "Schema compare & synchronize with generated sync script", "Schema Compare", "P"],
  ["R4.4", "Data compare: row-level diff with sync", "Data Compare", "P"],
  ["R4.5", "Table designer: visual column/key/index editing to ALTER review", "Table Designer", "P"],
  ["R4.6", "Bulk row copy between grids with type-aware formatting", "Copy/paste rows", "R"],
  ["R5.1", "Backup & restore UI with restore wizard and tail-log", "Backup/Restore", "M"],
  ["R5.2", "DBCC & integrity checks with streamed output", "DBCC commands", "M"],
  ["R5.3", "SQL Server Agent: jobs, schedules, alerts, operators", "Agent nodes", "M"],
  ["R5.4", "Maintenance plans wizard", "Maintenance Plan Wizard", "M"],
  ["R5.5", "Database Mail profiles and send test", "Database Mail", "M"],
  ["R5.6", "Security: logins/users UI, roles, permission viewer", "Security node", "M"],
  ["R5.7", "Extended Events sessions: list/create/view live", "Extended Events", "M"],
  ["R5.8", "Policy-Based Management: conditions, facets, policies, evaluate", "Policy Management", "M"],
  ["R6.1", "Configurable keybindings editor with chords and export/import", "Options > Keyboard", "R"],
  ["R6.2", "Font selection and UI zoom (Ctrl+wheel)", "Options / Zoom", "R"],
  ["R6.3", "Custom user themes over the base theme system", "Themes", "R"],
  ["R6.4", "Window management: multiple windows, window list, reset layout", "Window menu", "R"],
  ["R6.5", "Command palette upgrades: recents, fuzzy, pinned", "Command palette", "R"],
  ["R6.6", "Notification center: toasts for long ops, failures, updates", "Notifications", "R"],
  ["R6.7", "Drag & drop: files to import, table to query builder", "DnD", "R"],
  ["R6.8", "Undo/redo extension beyond grid cell undo", "Undo", "R"],
  ["R6.9", "Multi-cursor & column editing with discoverability hints", "Column editing", "R"],
  ["R6.10", "High-DPI & square-style pixel audit on every new surface", "Visual audits", "R"],
  ["R7.1", "Driver trait extraction behind the driver interface", "Architecture", "R"],
  ["R7.2", "Per-engine plan adapters into a normalized plan model", "Plan model", "R"],
  ["R7.3", "Per-engine metadata providers for OE/details/IntelliSense", "Metadata API", "R"],
];

const MILESTONES = [
  ["R1", "Editor & execution parity (SSMS core workflow)", "ssms-parity"],
  ["R2", "One-stop query optimization", "query-optimization"],
  ["R3", "Object Explorer & server management", "ssms-parity"],
  ["R4", "Data management & designers", "ssms-parity"],
  ["R5", "Administration & maintenance (MSSQL-first, gated)", "ssms-parity"],
  ["R6", "Professional UI polish", "ui-polish"],
  ["R7", "DBMS-ready architecture", "dbms-ready"],
];

const REUSE_NOTE = {
  R: "Engine-agnostic: builds on the shared driver interface; no rework when PostgreSQL/MySQL/SQLite land.",
  P: "Partial: generic framework + engine-specific provider; the provider slot is what a second engine implements.",
  M: "MSSQL-exclusive by nature; included because it matters. Recorded so the provider slot can be filled per engine.",
};

const existing = new Set((await api(`/repos/${REPO}/issues?state=all&per_page=200`)).map((i) => i.title));

const extraLabels = [
  ["ssms-parity", "e99695", "SSMS feature parity"],
  ["query-optimization", "0e8a6a", "One-stop query optimization tooling"],
  ["ui-polish", "c5def5", "Professional-grade UI features and polish"],
  ["dbms-ready", "bfdadc", "Future DBMS engines reusability"],
];
if (!DRY) {
  const have = new Set((await api(`/repos/${REPO}/labels?per_page=100`)).map((l) => l.name));
  for (const [name, color, description] of extraLabels) {
    if (!have.has(name)) await api(`/repos/${REPO}/labels`, { method: "POST", body: JSON.stringify({ name, color, description }) });
  }
}

const childNumbers = {};
for (const [id, title, ref, reuse] of ITEMS) {
  if (existing.has(`[${id}] ${title}`)) {
    console.log(`skip (exists): ${id} ${title}`);
    continue;
  }
  const mid = id.split(".")[0];
  const labels = [MILESTONES.find((m) => m[0] === mid)[2], "enhancement"];
  const body = `Roadmap item **${id}** of the v1.1 roadmap (docs/roadmap.md).\n\nSSMS reference: ${ref}.\nReuse: ${reuse} — ${REUSE_NOTE[reuse[0]] ?? REUSE_NOTE.R}\n\nFiled from the 2026-12-31 directive: next subversion focuses on professional-grade UI and all major SSMS features, with Navicator as a one-stop query-optimization tool.`;
  if (DRY) {
    console.log(`would file: ${id} ${title}`);
    continue;
  }
  const issue = await api(`/repos/${REPO}/issues`, {
    method: "POST",
    body: JSON.stringify({ title: `[${id}] ${title}`, body, labels, assignees: ["gmastergreatee"] }),
  });
  childNumbers[id] = issue.number;
  console.log(`filed #${issue.number} ${id}`);
}

for (const [mid, name, label] of MILESTONES) {
  const title = `Milestone ${mid}: ${name}`;
  if (existing.has(title)) {
    console.log(`skip (exists): ${title}`);
    continue;
  }
  const kids = ITEMS.filter((it) => it[0].startsWith(`${mid}.`)).map((it) => childNumbers[it[0]] ? `- [ ] #${childNumbers[it[0]]} ${it[0]} ${it[1]}` : `- [ ] ${it[0]} ${it[1]}`).join("\n");
  const body = `Tracking issue for milestone **${mid} — ${name}** of the v1.1 roadmap (docs/roadmap.md).\n\nChildren:\n${kids}\n\nWork proceeds five items at a time with code + adversarial tests + real CDP/OS-input GUI verification.`;
  if (DRY) {
    console.log(`would file: ${title}`);
    continue;
  }
  const issue = await api(`/repos/${REPO}/issues`, {
    method: "POST",
    body: JSON.stringify({ title, body, labels: ["tracking", label], assignees: ["gmastergreatee"] }),
  });
  console.log(`filed #${issue.number} ${title}`);
}
