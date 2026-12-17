# UI Design — "Revamped & Customizable"

Navicator's UI is designed from scratch: modern, themeable, rearrangeable —
and deliberately **not** a Navicat skin. This matters twice: better UX, and
clean separation from Navicat's trade dress (see "Legal separation" below).

## Design principles

1. **Customizable beats opinionated.** Theme, accent color, density, font
   size, and panel layout are user settings, not constants.
2. **Dark-first, light fully supported.** Three modes: dark, light, system
   auto. All colors come from CSS variables — no hardcoded hex in components.
3. **Keyboard-first.** Every action reachable by keyboard; sensible defaults;
   shortcut list documented in-app.
4. **Calm density.** Information-dense but not noisy; tables get room to
   breathe; chrome stays out of the way.
5. **No modal storms.** Side panels and inline editors instead of nested
   dialogs wherever possible.

## Design tokens (theme engine)

All styling consumes variables defined once per theme:

```css
:root {
  --nv-bg, --nv-bg-raised, --nv-border, --nv-text, --nv-text-muted,
  --nv-accent, --nv-accent-hover, --nv-accent-contrast,
  --nv-success, --nv-warning, --nv-danger,
  --nv-sidebar-bg, --nv-toolbar-bg,
  --nv-font-mono, --nv-radius, --nv-density-row-h, --nv-density-pad;
}
```

Customization settings (stored in `settings` table, applied instantly, no
reload):

| Setting | Options |
|---|---|
| Theme | Dark / Light / System |
| Accent color | Preset palette (teal, violet, amber, rose, lime, sky…) + custom hex picker |
| Density | Compact / Comfortable / Relaxed |
| Font size | 12–18 px (UI + editor scale together) |
| Mono font | System mono / user-selected installed font |
| Layout preset | "Classic" (sidebar left) / "Wide" (sidebar right) / "Focus" (sidebar hidden, tabs prominent) |
| Panel sizes | Draggable, persisted per layout preset |
| Reduce motion | On/off |

## Layout

```
┌────────────────────────────────────────────────────────────┐
│ Titlebar: app icon · connection badge · global search      │  (draggable region)
├──────────────┬─────────────────────────────────────────────┤
│ Sidebar      │ Workspace                                   │
│ • Connections│ • Tab bar (queries, tables, diagrams)       │
│ • Objects    │ • Active pane: editor / grid / diagram /    │
│   (tree)     │   form / settings                           │
│              │ • Status bar: connection, rows, timing      │
└──────────────┴─────────────────────────────────────────────┘
```

- Sidebar is collapsible and can move to the right (layout preset).
- Workspace tabs are closable, reorderable, and restore on restart.
- Status bar shows connection name, latency, row counts, query timing.

Distinctive elements vs. Navicat: rounded card-style tables, accent-colored
active-tab underline (not the classic blue tab), pill-shaped connection
badges, Lucide iconography, floating action buttons instead of dense
toolbars.

## Component inventory (custom design system)

Built as small internal components (no heavy UI framework) so the theme is
fully ours:

- `Tree` — generic node tree (drives schema browser; engine-agnostic per
  architecture doc)
- `DataTable` — virtualized, editable cells, column resize/reorder
- `EditorPane` — Monaco wrapper (highlighting, completions, GO batching)
- `DiagramPane` — React Flow wrapper
- `Dialog/Sheet` — accessible primitives (focus trap, ESC, ARIA)
- `Toast`, `ContextMenu`, `CommandPalette` (Ctrl+K)

Accessibility: full keyboard nav, visible focus rings, ARIA on tree/grids/
dialogs, contrast-checked theme pairs, `prefers-reduced-motion` honored.

## Legal separation from Navicat (the trade-dress plan)

Navicat's protected/trade-dress signals we deliberately avoid:

| Navicat signal | Navicator's answer |
|---|---|
| Blue-grey toolbar with glossy icons | Flat, themeable toolbar; Lucide line icons |
| Fixed left tree + top tab strip look | Rearrangeable layout presets; distinct tab styling |
| Blue accent, light-grey chrome | User-chosen accent; dark-first chrome |
| Icon set resembling their own suite | Original app logo + Lucide |
| Name similarity | "Navicator" is our working name — final naming pass before release (consider renaming if legal prefers; the UI is distinct regardless) |

We implement features, not their pixels: different layout defaults, different
color system, different iconography, different typography defaults. Nothing
is traced or copied from Navicat screenshots.

## Screens (v1)

1. **First-run:** welcome → create connection (or open sample config).
2. **Main:** connection sidebar + workspace tabs.
3. **Connection editor:** fields + test + password via keyring.
4. **Settings:** theme/accent/density/layout/font; history & snippet caps.
5. **Import wizard:** file → mapping → progress.

Each screen is specified in its milestone file under
[roadmap/](roadmap.md).