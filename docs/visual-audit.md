# Navicator visual audit (v1.0.0 build, 2026-12-23)

Method: installed release build driven over CDP (port 9222), one screenshot per
UI area, reviewed with a senior product-designer eye. Areas covered: welcome /
empty workspace, sidebar + schema tree, CRUD grid, query editor + results,
command palette, menu bar (Tools/Help), connection manager, settings,
dock panels (ER diagram, query history, snippets, query log), import wizard,
UI modes (Normal vs Advanced), About dialog, status bar.

## Findings

The app is functionally complete and internally consistent, but reads as a
flat dark-grey utility rather than a premium tool. Root causes, in priority
order:

- V-01 No elevation system. Title bar, menu bar, sidebar, docks, workspace,
  status bar and dialogs all sit on the same two or three greys separated by
  1px borders. Nothing casts a shadow, nothing reads as "above" another layer.
- V-02 Accent used only twice (primary button, palette highlight). Active
  tabs, selected rows, focus states and brand moments carry no accent, so the
  product has no visual identity beyond a blue button.
- V-03 Flat typography. Panel headers, section labels and body text are all
  ~11-12px in muted greys; no size/weight hierarchy, no display scale for the
  brand or welcome screen.
- V-04 Welcome/empty states are generic: centered icon + one line + buttons on
  plain grey. No brand presence, no depth.
- V-05 Grids/tables: no zebra striping, weak header separation, cramped
  toolbar buttons, plain pagination bar.
- V-06 Dialogs are utilitarian: dense forms, tiny labels, no grouping or icon
  cues; the About dialog is a small undecorated box.
- V-07 Menu bar items have no hover/active accent and shortcut hints are
  misaligned with item text.
- V-08 Status bar is one undecorated text row: no connection dot, no
  separators, no elevation, no iconography.
- V-09 ER diagram table cards are cramped and overlapping; edges are hard to
  trace; no zoom/minimap affordances visible.
- V-10 Scrollbars are heavy default-styled blocks (visible in the tree).
- V-11 Buttons/rows lack visible focus-visible states (inputs have good rings,
  controls do not).
- V-12 Workspace tab pills barely distinguish the active tab from inactive.

## Things that could be improved

### P1 - design polish (this pass)
1. Elevation + surface tokens: layered backgrounds and soft shadows for
   title bar, sidebar, dock toolbars, status bar, dialogs, palette.
2. Accent system: active-tab underline, accent-tinted selection/hover on
   rows and menu items, accent focus-visible rings on all controls.
3. Typography hierarchy: stronger panel/section headers (size + weight +
   letter-spacing), larger brand and welcome title, brighter primary text.
4. Welcome screen: gradient brand glow, card-style action group, clearer tips
   block.
5. Grids: zebra rows, row hover, sticky tonal header, taller comfortable rows,
   styled pagination bar.
6. Dialogs: grouped sections with headers, more air, styled theme cards,
   richer About brand panel.
7. Menu bar: hover/active accent tint, aligned shortcut column.
8. Status bar: connection status dot, separators, subtle top elevation.
9. Scrollbars: slim, rounded, hover-only emphasis.
10. Active workspace tab indicator + better inactive tab hover.

### P2 - quick UX wins (post-pass candidates)
1. Grid: column resize handles + persisted widths; "add row" focus flow.
2. Tree: keyboard type-ahead; sticky expanded-path breadcrumb.
3. Query editor: results split drag handle; result row context menu (copy row
   as SQL/CSV).
4. Palette: recent commands section; fuzzy-match highlighting in results.
5. Connection manager: per-engine field presets + "test on save" option.
6. Status bar: click-to-copy of connection string; run summary as tooltip.
7. ER diagram: fit-to-view button and edge highlighting on card hover.
8. Settings: live theme preview on card hover before applying.

### P3 - feature ideas (post-v1 backlog)
1. Query plan viewer (execution plan graph) next to results.
2. Schema compare / sync between two connections.
3. Result charts (bar/line preview of numeric columns).
4. Session-level variable/parameter panel for queries.
5. Plugin/extension surface for custom commands.
6. Multi-window support (second workspace window).
7. Backup/restore of the whole app state (connections + snippets + history).

## Status

P1 implemented in the polish pass following this audit (see git history and
regenerated `docs/gallery.md` screenshots).

## Issue backlog (working list, solved one by one)

Tracked here; each issue gets its own commit once its gates pass
(tsc + vitest; + cargo test/clippy when Rust changes) and a visual
verification pass via CDP before the batch is pushed.

- [x] I-1 Grid: column resize handles + persisted widths; "add row" focus flow
- [x] I-2 Tree: keyboard type-ahead; sticky expanded-path breadcrumb
- [x] I-3 Query editor: results split drag handle; result row context menu
      (copy row as SQL/CSV)
- [x] I-4 Palette: recent commands section; fuzzy-match highlighting
- [x] I-5 Connection manager: per-engine field presets + "test on save"
- [x] I-6 Status bar: click-to-copy connection string; run summary tooltip
- [x] I-7 ER diagram: fit-to-view button; edge highlighting on card hover
- [x] I-8 Settings: live theme preview on card hover before applying
