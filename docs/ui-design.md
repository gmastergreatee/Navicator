# UI Design — Premium, Calm, and Fully Customizable

Navicator's UI is designed from scratch: a **premium editing and querying
experience** wrapped in a **calm, uncluttered shell** that users can reshape —
layout, density, fonts, and colors are all user settings, saved as reusable
**modes** and **schemes**. It is deliberately **not** a Navicat skin, which
matters twice: better UX, and clean separation from Navicat's trade dress (see
"Legal separation" below).

## See it running

Current build (M2 — schema browser), captured live on Windows:

<img src="screenshots/main-window.png" alt="Navicator main window" width="720">

*Main window in Advanced mode: borderless titlebar with in-app window
controls, menu bar, the connection list in the sidebar with per-connection
test/edit/delete actions, connection details, and the always-visible status
bar.*

<img src="screenshots/m2-schema-tree.png" alt="Schema browser tree" width="720">

*Schema browser in Advanced mode: the selected connection's tree expands
databases → schemas → objects with lazy loading and per-node refresh/copy
actions; selecting a node opens the workspace detail pane (catalog metadata +
lazy DDL viewer).*

The full set of screenshots — node detail, generated DDL, connection
manager, command palette, settings, the light theme variant and Minimal mode
— is in the [screenshot gallery](gallery.md).

## Design principles

1. **The editor is the product.** The premium experience wins or loses in the
   SQL editor and the results grid. Everything else stays out of the way.
2. **Calm by default.** Three built-in modes — **Minimal** (chrome-free, focus
   on content), **Normal** (the everyday default), and **Advanced** (full
   tooling visible). Custom modes let users save any combination they like.
   No permanent toolbar spam.
3. **Customizable beats opinionated.** Layout, density, fonts, and every color
   are settings, not constants — saved as named schemes users can keep and
   switch between.
4. **Keyboard-first.** Every action reachable by keyboard; a command palette
   for everything; shortcuts shown in-context (tooltips on hover).
5. **Dark-first, light fully supported.** Dark, light, and system-follow modes,
   each with multiple base color themes; per-tab and per-window color and font
   overrides.
6. **Deliberate chrome.** Side panels, inline editors, and the command palette
   replace nested dialogs wherever possible — with one deliberate exception
   (user directive, 2026-12-20): the connection manager (new/edit connection)
   and Settings open as a large centered modal popup, Navicat-style, never a
   side drawer. The rule against modal storms still governs everything else.
7. **Nothing platform-specific in the UI.** Same layout and shortcuts on
   Windows and Linux (v1 targets); modifier keys resolve per platform.

## UI modes (the "look" presets)

A **mode** is a saved combination of layout + density + feature visibility.
Three defaults ship in the box (Minimal, Normal, Advanced); users can save as
many custom modes as they want. Two pieces of chrome render in EVERY mode —
the menu bar (File / Edit / View / Tools / Window / Help) and the thin,
informational status bar — so nothing essential ever depends on the mode.
The window itself is **borderless**: the native frame is replaced by an
in-app titlebar — drag region (double-click toggles maximize), brand, and
the Windows/Linux caption buttons — which renders in every mode too.

Borderless chrome requires explicit window permissions in
`src-tauri/capabilities/default.json` (`allow-close`, `allow-minimize`,
`allow-maximize`, `allow-unmaximize`, `allow-start-dragging`): Tauri v2's
`core:window:default` grants only state getters plus the internal
double-click-maximize toggle, so without these the caption buttons and the
drag region fail silently (verified against tauri 2.13.1's ACL errors,
relayed to the vite console in dev).

### Minimal (default)

The calm, focus-first mode. Nothing visible that isn't being used.

- The connection list starts **collapsed**; a Blender-style edge toggle on the
  window edge brings it back on demand. The workspace owns the full window.
- The persistent status bar still renders at the bottom — thin, informational,
  never hidden in any mode.
- Command palette (⌘K/Ctrl+K) is the primary navigation — schema tree,
  connections, history, settings all reachable from it.
- Contextual affordances on hover/selection (toolbar appears when text is
  selected; connection indicator is a subtle dot, tooltip on hover).
- Density: compact chrome, generous content spacing.

### Normal (everyday default)

The Navicat-style default view, minus the ribbon: connection list visible on
the left, one calm content area, persistent status bar. No inspector, no
pinned toolbars, no side panels. Most users will live here; it is also the
baseline the other modes build on.

### Advanced (power mode)

Everything visible for heavy daily use.

- Three-pane layout: **schema tree** (left) · **editor** (center) · **inspector**
  (right, collapsible) + persistent **status bar** (connection, timer, rows).
- Editor toolbar with visible execution controls, format button, and result-set
  navigation.
- Query history, snippets, query log, and connection list accessible without
  the palette.
- Density: comfortable; all panels pinned and resizable.
- Extra diagnostics available: execution plan, server messages, timing breakdown.

### Custom modes

- Users can duplicate any built-in default, tweak anything (layout,
  visibility, density, fonts, colors), and **save it as a named mode**.
- Modes are stored in the local SQLite store (`ui_modes` table, see
  `architecture.md`) and synced across windows via the theme service.
- Switching modes is instant (one command in the palette, or a toolbar
  dropdown in Advanced mode) and never loses open tabs or unsaved edits.
- Mode scope: **global** (applies to all windows). Per-tab overrides layer on
  top (see themes below).

## Theme system

Three independent layers, each overridable at different scopes:

1. **Base color themes** — a set of named palettes (see below). Every base
   theme ships in **dark** and **light** variants.
2. **Per-scope overrides** — colors and fonts can be overridden **per tab** or
   **per window**, layered on top of the active base theme.
3. **Saved schemes** — the current combination (base theme + overrides + font
   settings + density + accent) can be saved under a **custom name** and
   recalled later, from any window.

### Base color themes (ship with the app)

Each theme defines the full token set (below) in dark + light. All are
original, tuned for long editing sessions:

| Theme | Character | Dark | Light |
|---|---|---|---|
| **Slate** (default) | neutral cool gray, blue accent | ✅ | ✅ |
| **Obsidian** | near-black, amber accent | ✅ | ✅ |
| **Harbor** | deep teal-navy, cyan accent | ✅ | ✅ |
| **Paper** | warm off-white, ink text | ✅ | ✅ |
| **Contrast** | high-contrast, accessibility-tuned (WCAG AAA) | ✅ | ✅ |
| **Solarized** | classic low-contrast dual palette | ✅ | ✅ |

Users can **edit any theme's colors** (full token editor with live preview)
and save the result as a custom base theme. Built-ins are never mutated —
editing a built-in creates a derived custom theme.

### Per-tab and per-window overrides

- **Per tab**: any open editor tab can carry its own color scheme and font
  (e.g., a "prod" tab in a red-tinted theme, a "reading" tab in large serif-ish
  mono). Set via the palette (`Theme: this tab…`) or the tab context menu.
- **Per window**: window-level override applies to everything in that window
  except tabs that carry their own override.
- **Resolution order** (most specific wins): tab → window → global mode →
  base theme. Inherited values show as "inherited" in the editor and can be
  cleared to fall back.
- Overrides are stored per window/tab in the SQLite store and restored on
  reopen; per-tab overrides survive tab re-open from history.

### Fonts

- Editor font: any installed monospace font, size, line height, ligatures
  toggle. Live preview in settings.
- UI font: any installed font (separate from editor font).
- Font settings are part of a saved scheme (so "my scheme" = colors + fonts +
  density + layout in one named package).

### Theme tokens (the contract)

Every component consumes CSS variables; **no hardcoded colors anywhere**.
Light/dark and all custom themes are just different token values:

```css
:root {
  /* surfaces */
  --nv-bg, --nv-bg-raised, --nv-bg-sunken, --nv-border, --nv-border-strong,
  /* text */
  --nv-text, --nv-text-muted, --nv-text-faint,
  /* accents & semantics */
  --nv-accent, --nv-accent-hover, --nv-accent-text,
  --nv-success, --nv-warning, --nv-danger, --nv-info,
  /* editor-specific */
  --nv-editor-bg, --nv-editor-selection, --nv-editor-caret,
  --nv-syntax-keyword, --nv-syntax-string, --nv-syntax-number,
  --nv-syntax-comment, --nv-syntax-type, --nv-syntax-function,
  --nv-syntax-variable, --nv-syntax-operator,
  /* grid-specific */
  --nv-grid-header-bg, --nv-grid-row-alt, --nv-grid-cell-edited,
  --nv-grid-selection, --nv-grid-null,
  /* chrome */
  --nv-scrollbar, --nv-scrollbar-hover, --nv-focus-ring
}
```

- Themes are applied by swapping a token block on `<html>` (one class or
  inline custom properties) — instant, no re-render flash.
- System-follow mode listens to the OS color-scheme preference and switches
  the active variant of the current base theme.
- The token editor validates contrast (WCAG AA minimum between text and
  background pairs) and warns before saving inaccessible combinations.

## Layout model

- **Window → workspace.** One window can hold multiple **tabs**, each a
  document (SQL editor, table data grid, ER diagram — all tabs are documents).
- **Every surface is a dockable window (M5, user directive 2026-12-20).** Each
  window type (Connections, Query Editors, Results, …) is a distinct kind of
  window. Every panel carries a Blender-style type dropdown at its top-left
  listing all window types; picking a type converts that panel in place.
  Splitting a panel's edge/corner mirrors the same live window with independent
  per-viewport view state (Blender-style); dropping a window on another panel's
  center merges both into one tabbed composite panel (VS-style), and an edge
  drop performs a directional split instead. Composite panels register a
  temporary custom type in the dropdown collection, removed when its last
  reference closes. Only the menu bar and status bar are fixed chrome — see
  [roadmap/m5-panel-docking.md](roadmap/m5-panel-docking.md). Panels stay
  collapsible and resizable throughout.
- **Tab bar**: compact, overflow scrolls; pinned tabs supported; each tab has
  an unsaved-dot and an optional per-tab theme dot. Tab headers are SQUARE with
  a polished Navicat-style look (user directive, 2026-12-20) — no rounded
  corners; colors stay on-theme through the token system.
- **Command palette** (Ctrl/⌘+K): fuzzy search over connections, schemas,
  tables, saved queries, history, modes, themes, and every command. The single
  most important navigation surface in Minimal mode.
- **Status bar** — always visible in EVERY mode: connection, database,
  execution timer, row count, mode indicator. Thin and informational; it is
  never mode-dependent chrome.
- **Menu bar** (File / Edit / View / Tools / Window / Help) — renders in every
  mode, built from a pure data model: commands derive their enabled/checked
  state from app state (so behaviour is testable without a DOM), and future
  milestones register new items in the model, never in the renderer.
  Not-yet-built features appear disabled from day one.

## The premium editor experience (M3 focus)

The SQL editor is where Navicator must be best-in-class. Target parity with
DataGrip/TablePlus-grade intelligence, in a Tauri webview.

### Editor core

- **Monaco Editor** (`monaco-editor`) as the editing engine — it is the VS Code
  engine and gives us:
  - T-SQL syntax highlighting (custom monarch tokenizer for T-SQL: keywords,
    types, functions, system objects, bracket matching).
  - **IntelliSense**: context-aware completions fed from live schema metadata
    (databases, schemas, tables, columns, views, procedures, functions) via a
    Monaco completion-item provider; snippet completions; quick suggestions.
  - **Multi-cursor**, column (box) selection, **vim mode** (optional),
    find/replace with regex, folding, minimap (off by default), bracket guides.
  - **Signature help** and parameter hints for built-in and user functions.
- **Execution**:
  - Run all / run selection / run statement-at-caret; Ctrl+Enter and
    Ctrl+Alt+Enter equivalents.
  - **Multi-statement batches** with per-statement results (tabs per result
    set), executed sequentially over the TDS connection (verified in M0).
  - Cancellation mid-flight (top K / attention-drain cancel path).
  - Progress pill with elapsed time; row counts and duration per result.
  - **Explain / show execution plan** (graphical plan view in Advanced mode).
- **Formatting**: T-SQL-aware formatter. Strategy: use `sql-formatter`
  (dialect id `transactsql`) as the baseline; evaluate a CST-based formatter
  (`prettier-plugin-sql-cst`) later for correctness on complex T-SQL. Format
  selection, format document, and format-on-paste are all settings. *(Baseline
  wrapper shipped in M3 Stage E; scope wiring lands in Stage F.)*
- **Query safety**: configurable auto-rollback / confirm-before-DML on
  non-SELECT statements; "affected rows" shown after DML with an undo hint
  where the driver supports it.
- **Persistence**: every tab auto-saves its text, cursor, selection, and
  scroll position (debounced) into the SQLite store; restoring a window
  reopens tabs exactly.
- **History**: per-connection query history (M8) with re-run, copy, and
  "open in new tab"; statement-level history extracted by splitting on
  batch separators.

### Results grid (premium table experience)

- **Virtualized rendering** (windowed rows) — smooth at 100k+ rows; the M0
  fetch spike informs paging strategy (fetch-ahead + incremental render).
- Column headers: resize, reorder, sort (single/multi), hide, pin.
- **Cell editing with diff-review-before-save** (the CRUD-grid differentiator,
  M4): edits are staged locally, shown with a visual diff, reviewed in a
  side panel, then committed in one transaction with conflict detection
  (`WHERE <pk> AND <original values>`); on conflict, the user chooses
  overwrite / merge / skip per row.
- Nulls rendered distinctly (`NULL` ghost text, not empty cells); data types
  color-coded (numbers right-aligned, dates, GUIDs, booleans with toggles).
- **Copy** selection as CSV / TSV / JSON / Markdown table / SQL INSERT;
  **paste** from clipboard into the grid.
- **Export** result set to CSV/JSON/SQL file (M7) and **import** via the
  native bulk-copy path (M0 verifies `bulk_insert` throughput).
- Aggregation bar: sum/avg/min/max/count over selected cells (status area).
- Row details: click a row → side panel with all columns, editable (the
  TablePlus-style inline sidebar editor).
- Result tabs: each statement in a batch gets its own results tab; a "messages"
  tab shows server messages, notices, and affected-row counts.

**Implemented (M3 Stage D):** the read-only half of the grid ships — windowed
rendering (`ResultGrid.tsx`: fixed 24px rows, sticky header, overscan, on-demand
`query_page` windows de-duplicated through an in-flight set; unfetched windows
render empty cells, never fake NULLs), NULL ghost text, numeric right-alignment
(the backend sends numerics as full-precision strings), compact-JSON rendering
for nested values, per-result CSV export via the native save dialog into
`result_export_csv`, and a `ResultsPane` with a Messages tab (synthesized SQL
echo + status lines per batch: `OK — N row(s), T`, error text, "Cancelled",
plus backend notices as info lines) and one "Result N" tab per result set,
numbered across the whole run in batch order. Run/Cancel live in a fixed
controls row beside the scrolling tab bar so they never hide behind overflow;
live progress ("Running batch X of Y · elapsed") replaces Run while a run is
in flight, filtered per connection and generation-guarded against stale events.

**Navicat Premium 18 reference (observed live):** its Query Editor shows an
in-window tab with its own toolbar; Run sits under the Query menu; the Results
pane has Message | Summary | Result N tabs, each result carrying Data | Info
sub-tabs; grid headers are bold with the first row pre-selected and numerics
right-aligned; each result tab shows a timestamp tooltip; Messages echo the SQL
then `> OK` / `> Query Time`. Navicator keeps the same information architecture
(one results tab per statement + Messages) while differing in execution model
(GO batches, not per-statement editor tabs) and visual language — see
"Legal separation from Navicat (trade dress)".

Planned beyond Stage D (M4/M7): column resize/reorder/sort/hide/pin, staged
cell editing with diff review, copy-as formats, aggregation bar, row-details
sidebar, Summary tab.

### Editor quality-of-life

- SQL snippets with `${cursor}` placeholders (M8); snippet library per
  connection and global.
- Comment toggling, line duplication, case-toggle for keywords (settings).
- "Copy as" for any selection: as SQL, as CSV, as JSON, as Markdown.
- Drag-and-drop tables from the schema tree into the editor to insert
  `SELECT … FROM …` or generate an INSERT template.
- Auto-format on paste (opt-in), trailing-whitespace trim, consistent
  indentation settings per user.

## Keyboard & accessibility

- **Command palette** (Ctrl/⌘+K or Ctrl/⌘+P) — search everything, run every
  command. Both bindings are global: no editor-scoped command claims either
  key, so the palette opens regardless of focus.
- Editor (shipped): Ctrl+Enter (smart run — selection wins, else
  statement-at-caret), Ctrl+Alt+Enter (run all), Ctrl+S (save tab), Ctrl+W
  (close tab), Ctrl+/ (toggle comment, Monaco default), Ctrl+Shift+F (format
  document) — plus Monaco defaults Ctrl+D (multi-cursor) and Alt+Up/Down
  (move line). Vim mode is a planned option, not yet shipped.
- Grid: arrows navigate, Ctrl+arrows extend selection, Ctrl+C/V, F2 edit,
  Esc cancel, Enter commit cell.
- Modes/themes switchable from the palette without opening settings.
- Accessibility: full keyboard path for every feature, focus rings from
  tokens, screen-reader labels on all controls, high-contrast theme, reduced-
  motion option (respects OS preference where available).

## Motion

Four global levels (Settings → Motion), wired through `html[data-motion]`
and `--nv-motion-*` CSS variables so a single switch scales or zeroes every
transition and animation in the app:

- **Off** — all motion stopped; also the mapping of the OS
  `prefers-reduced-motion` hint unless the user picks a louder level.
- **Normal** — calm ~160ms ease-out transitions, staggered entrances.
- **Extra Cool** — slower, springy easing with overshoot; bouncier entrances.
- **Party time** — in the spirit of FL Studio's "Entertain me" animation
  level: spring-physics entrances, hover pops, transient pointer-triggered
  wiggles. The fun comes from the interaction itself, not from constant
  background noise.

Every duration and easing curve derives from the variables, so new
animations inherit the active level automatically. An explicit Extra/Party
choice overrides the OS reduced-motion hint; Off/Normal honor it.

## Settings model

All UI state is one JSON document per scope, stored in SQLite:

```jsonc
// global settings (ui_settings row)
{
  "mode": "minimal",              // active UI mode id
  "modes": [ /* saved mode definitions */ ],
  "theme": {
    "base": "slate-dark",         // base color theme id
    "scheme": null,               // saved scheme id (overrides base if set)
    "schemes": [ /* saved schemes: colors+fonts+density+layout */ ],
    "overrides": {                // per-scope overrides
      "window:<id>": { "…": "…" },
      "tab:<id>":    { "…": "…" }
    }
  },
  "fonts": { "ui": "…", "editor": "…", "editorSize": 13, "lineHeight": 1.5 },
  "density": "compact",
  "motion": "normal"               // off | normal | extra | party
}
```

- Mode and scheme definitions are versioned and migratable (schema `version`
  column), so saved customizations survive upgrades.
- Export/import of schemes as files (share a theme with a teammate).
- Reset-to-default is one action per scope (never silently resets).

## Implementation notes

- Theme engine: a small TS module owning the token map; applies tokens as CSS
  custom properties on `<html>`; exposes `applyTheme(tokens)`, `applyScope(scope)`.
  Components only ever reference `var(--nv-*)`.
- Monaco is lazy-loaded (code-split) so app start stays fast; its theme is
  generated from the same token map (single source of truth).
- Mode/scheme persistence via `tauri-plugin-sql` (SQLite) — same store as
  connection metadata; no separate config files.
- All settings changes are instant (no restart); theme swap is a class/property
  toggle with a 120ms cross-fade (respecting reduced-motion).

## Legal separation from Navicat (trade dress)

Navicat's identity is a specific blue-and-white palette, ribbon-heavy layout,
and icon set. Navicator differentiates:

- **Original logo** (compass/navigation motif) — not a table/grid glyph.
- **Lucide icons** (ISC) instead of Navicat's proprietary icon font.
- **Layout presets** (Minimal/Normal/Advanced/custom) instead of a fixed ribbon.
- **Token-driven theming** with six+ base palettes instead of one blue theme.
- Distinct typography and spacing scale; no Navicat-style tab strips or
  toolbar iconography.

These choices keep the UX independently strong while staying clear of
Navicat's visual identity.
