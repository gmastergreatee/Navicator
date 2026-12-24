# User guide

Navicator is a free, open-source database workbench focused on Microsoft SQL
Server. Its design and working is influenced by Navicat — there is no
Navicat inside it; it is Navicator.

## Getting started

1. Install Navicator (Windows installer, MSI, or portable zip) and launch it.
2. Press **Ctrl+N** (or use the Connections panel) to open the connection
   manager.
3. Fill in server, authentication and database, then **Test** and **Save**.
   Passwords are stored in the OS keyring, never in plain text.
4. Select the connection: the schema tree loads lazily on the left, and the
   status bar always shows the live connection state.

## Schema browser

- Expand databases → schemas → Tables / Views / Procedures to browse objects.
- Click any node for the **Node Inspector**: column lists, keys, generated
  DDL, and one-click actions (select top rows, edit data, diagram).
- Per-node refresh and copy actions live on the node toolbar; system objects
  can be hidden in Settings → Schema.

## SQL editor

- **Ctrl+Enter** runs the current statement (or the selection) and opens a
  result tab per statement; multi-batch scripts run sequentially with live
  progress and cancel.
- Autocomplete suggests schema objects; results export to CSV from the tab.
- Open as many tabs as you like; each keeps its own text and results.

## Editing table data

- Open a table from the tree or the inspector to get the editable grid.
- Edits are staged locally; **review the change set, then save** — nothing is
  written until you save. Unquoted empty cells are NULL by default; quoting an
  empty value stores an empty string.
- Identity columns are marked; paging is server-side and fast on large tables.

## Import & export

- **Tools → Import CSV…** opens a three-step wizard: target table and file
  (delimiter, encoding, quote character, NULL representation, header rows),
  column mapping with auto-mapping and type guessing, then run. Imports go in
  parameterized batches inside one transaction with progress and cancel.
- Any result set exports to CSV from its tab toolbar.

## History, snippets & query log

- **View → Query History** — every editor run is recorded with timing and
  status; search on Enter, filter by connection, re-run into a new tab.
- **View → Snippets** — save title + SQL + tags; insert at the caret; move a
  whole library between machines via JSON import/export.
- **View → Query Log** — in-memory log of every statement Navicator sends,
  with categories (editor / grid / internal), filters, and size-capped result
  snapshots you can expand inline.

## Layout, modes & themes

- Every surface is a docked panel: drag tabs to dock, float, mirror-split or
  close. The connection list stays visible in every mode; the status bar is
  always visible.
- **View → Save arrangement to mode** persists the live layout into a mode
  (Minimal / Normal / Advanced and any custom mode).
- Settings control base themes × dark/light, accent colors, density, and the
  global motion setting (Off / Normal / Extra Cool / Party time).

## Keyboard shortcuts

| Shortcut | Action |
|---|---|
| Ctrl+K / Ctrl+P | Command palette (every action, searchable) |
| Ctrl+N | New connection (connection manager) |
| Ctrl+Enter / F5 | Run statement / selection in the editor |
| Ctrl+O | Open a .sql file in a new editor tab |
| Ctrl+Shift+S | Save the active tab to a .sql file |
| F2 / Enter | Edit the focused grid cell |
| Ctrl+Z / Ctrl+X | Undo / cut staged grid edits |

## Troubleshooting

- **SmartScreen warning** — v1.0 installers are unsigned; choose *More info →
  Run anyway*. See [release signing](release-signing.md).
- **WebView2 missing** — the installer downloads the Evergreen WebView2
  runtime on first install; keep network access available during setup.
- **Connection fails** — verify SQL Server is reachable and SQL auth is
  enabled; the connection manager's Test button reports the exact driver error.
