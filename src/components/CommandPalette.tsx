/**
 * Command palette (Ctrl+K / Cmd+K / Ctrl+P): the primary navigation surface,
 * and the ONLY navigation in Minimal mode (docs/ui-design.md). Fuzzy search
 * across connections, modes, themes, and commands; full keyboard operation.
 * While a query tab is mounted (M3 Stage F), editor commands join the list —
 * they are registry-gated no-ops anyway, but hiding them keeps the surface
 * honest about what can actually run.
 */

import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { en as t } from "../i18n/en";
import {
  selectModes,
  selectConnection,
  setMode,
  setThemeBase,
  useApp,
  openManager,
  openSettings,
  openImport,
  requestClosePalette,
} from "../state/store";
import { BUILTIN_THEMES } from "../theme/builtin";
import { fuzzyHighlight, fuzzyMatch } from "../util/fuzzy";
import { loadRecents, pushRecent } from "../util/recents";
import { Icon, type IconName } from "./icons";
import { useEnterMotion, useOverlayClose } from "./overlay-motion";
import { trapTab, useRestoreFocus } from "../util/focus";
import { useActiveEditor } from "../editor/activeEditor";
import { useGridStore } from "../editor/gridStore";
import { openSqlFile, saveSqlFile } from "../editor/fileActions";
import {
  closeActiveTab,
  formatDocument,
  formatSelection,
  restoreBookmark,
  runAll,
  runQuery,
  saveActiveTab,
  toggleCommentActive,
} from "../editor/actions";
import { useBookmarks } from "../editor/bookmarkStore";
import { dockActivate, dockActivateType, dockEnsure } from "../dock/dockStore";
import { PANEL_ID } from "../dock/layout";
import { newTab } from "../editor/workspace";

interface PaletteItem {
  key: string;
  section: "recent" | "connections" | "modes" | "themes" | "commands";
  label: string;
  icon: IconName;
  /** Optional color dot rendered in place of the icon (theme rows). */
  swatch?: string;
  run: () => void;
}

export default function CommandPalette({ onClose }: { onClose: () => void }) {
  const state = useApp();
  // Editor commands appear only while a query tab is mounted (Stage F).
  const editorActive = useActiveEditor();
  // M4 Stage F: grid navigation entries appear only while a grid doc exists.
  const gridActive = Object.keys(useGridStore().docs).length > 0;
  // R1.7: bookmark restore entries appear while any bookmark exists.
  const bookmarks = useBookmarks();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  // I-4: MRU command keys (loaded once; refreshed on every run). Keys that no
  // longer resolve to an item (e.g. a command whose gate closed) are skipped.
  const [recents, setRecents] = useState<string[]>(() => loadRecents());
  const inputRef = useRef<HTMLInputElement>(null);
  // Audit #82/#83: Tab stays inside the palette card; focus returns to the
  // trigger (menu button / palette keybind context) on close.
  const cardRef = useRef<HTMLDivElement>(null);
  useRestoreFocus();
  // Store-driven exit phase: scrim click / Escape call requestClosePalette,
  // which keeps the overlay mounted while its exit animation plays; onClose
  // fires when the animation ends (or after the fallback timeout).
  const { onAnimationEnd } = useOverlayClose(state.paletteClosing, onClose);
  const requestClose = requestClosePalette;
  const partyEnter = useEnterMotion();

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const items = useMemo<PaletteItem[]>(() => {
    const list: PaletteItem[] = [];

    list.push(
      {
        key: "cmd-manager",
        section: "commands",
        label: t.palette.openManager,
        icon: "database",
        run: () => openManager(null),
      },
      {
        key: "cmd-settings",
        section: "commands",
        label: t.palette.openSettings,
        icon: "settings",
        run: () => openSettings(),
      },
      {
        key: "cmd-history",
        section: "commands",
        label: t.palette.queryHistory,
        icon: "refresh",
        run: () => {
          dockEnsure(PANEL_ID.history, "history", t.menu.queryHistory);
          dockActivate(PANEL_ID.history);
        },
      },
      {
        key: "cmd-snippets",
        section: "commands",
        label: t.palette.snippets,
        icon: "code",
        run: () => {
          dockEnsure(PANEL_ID.snippets, "snippets", t.menu.snippets);
          dockActivate(PANEL_ID.snippets);
        },
      },
      {
        key: "cmd-templates",
        section: "commands",
        label: t.palette.templateExplorer,
        icon: "code",
        run: () => {
          dockEnsure(PANEL_ID.templateExplorer, "templateExplorer", t.menu.templateExplorer);
          dockActivate(PANEL_ID.templateExplorer);
        },
      },
      {
        key: "cmd-querylog",
        section: "commands",
        label: t.palette.queryLog,
        icon: "refresh",
        run: () => {
          dockEnsure(PANEL_ID.queryLog, "queryLog", t.menu.queryLog);
          dockActivate(PANEL_ID.queryLog);
        },
      },
      {
        // R2.1 — Execution Plan viewer (estimated plans, planStore). The View
        // menu had this entry but the palette did not (milestone audit).
        key: "cmd-planviewer",
        section: "commands",
        label: t.palette.executionPlan,
        icon: "refresh",
        run: () => {
          dockEnsure(PANEL_ID.planViewer, "planViewer", t.menu.executionPlan);
          dockActivate(PANEL_ID.planViewer);
        },
      },
      {
        // R2.4 — Query Store panel (top queries, regressions, forced plans).
        key: "cmd-querystore",
        section: "commands",
        label: t.palette.queryStore,
        icon: "refresh",
        run: () => {
          dockEnsure(PANEL_ID.queryStore, "queryStore", t.menu.queryStore);
          dockActivate(PANEL_ID.queryStore);
        },
      },
      {
        // R2.5 — Index management panel (list, create/edit, rebuild/reorganize/drop).
        key: "cmd-indexes",
        section: "commands",
        label: t.palette.indexes,
        icon: "refresh",
        run: () => {
          dockEnsure(PANEL_ID.indexes, "indexes", t.menu.indexes);
          dockActivate(PANEL_ID.indexes);
        },
      },
      {
        // R2.6 — Statistics management panel (list/create/update/drop per table).
        key: "cmd-stats",
        section: "commands",
        label: t.palette.stats,
        icon: "refresh",
        run: () => {
          dockEnsure(PANEL_ID.stats, "stats", t.menu.stats);
          dockActivate(PANEL_ID.stats);
        },
      },
      {
        // R2.7 — Database tuning advisor (missing-index suggestions + apply).
        key: "cmd-tuning",
        section: "commands",
        label: t.palette.tuning,
        icon: "refresh",
        run: () => {
          dockEnsure(PANEL_ID.tuning, "tuning", t.menu.tuning);
          dockActivate(PANEL_ID.tuning);
        },
      },
      {
        // R2.8 — Active session monitor (sp_whoisactive-style list + kill).
        key: "cmd-sessions",
        section: "commands",
        label: t.palette.sessions,
        icon: "refresh",
        run: () => {
          dockEnsure(PANEL_ID.sessions, "sessions", t.menu.sessions);
          dockActivate(PANEL_ID.sessions);
        },
      },
      {
        // R2.10 — Slow queries from the plan cache (top-N by total elapsed).
        key: "cmd-slowqueries",
        section: "commands",
        label: t.palette.slowQueries,
        icon: "refresh",
        run: () => {
          dockEnsure(PANEL_ID.slowQueries, "slowQueries", t.menu.slowQueries);
          dockActivate(PANEL_ID.slowQueries);
        },
      },
      {
        // R3.2 — Object Explorer Details (SSMS F7: tabular view of the tree node).
        key: "cmd-objectdetails",
        section: "commands",
        label: t.palette.objectDetails,
        icon: "refresh",
        run: () => {
          dockEnsure(PANEL_ID.objectDetails, "objectDetails", t.menu.objectDetails);
          dockActivate(PANEL_ID.objectDetails);
        },
      },
    );

    const connId = state.selectedConnectionId;
    if (connId !== null) {
      // Palette-first navigation: create a query tab on the selected
      // connection and surface the editor panel (the tab-strip button is the
      // only other way to start a query).
      list.push({
        key: "cmd-new-query",
        section: "commands",
        label: t.palette.newQuery,
        icon: "plus",
        run: () => {
          // Audit #110: clear a selected tree node first — NodeDetail covers
          // the tab strip, so the new tab would otherwise be invisible.
          // Dead-end fix: dockActivateType re-creates the closed built-in
          // editor panel (a bare dockActivate throws when it was closed).
          selectConnection(connId);
          newTab(connId);
          dockActivateType("queryEditor");
        },
      });
      // M7 Stage D: CSV import needs a selected connection (Tools → Import
      // CSV is gated the same way).
      list.push({
        key: "cmd-import-csv",
        section: "commands",
        label: t.palette.importCsv,
        icon: "table",
        run: () => openImport(),
      });
      // SSMS parity: opening a .sql file creates a tab on the selected
      // connection, so it is gated the same way.
      list.push({
        key: "cmd-open-file",
        section: "commands",
        label: t.palette.openFile,
        icon: "folder",
        run: () => void openSqlFile(connId),
      });
    }

    if (editorActive !== null) {
      // M3 Stage F editor commands — the registry guarantees an instance, but
      // every action re-checks it at run time anyway (no-ops are safe).
      list.push(
        { key: "cmd-run-query", section: "commands", label: t.palette.runQuery, icon: "play", run: runQuery },
        { key: "cmd-run-all", section: "commands", label: t.palette.runAll, icon: "refresh", run: runAll },
        { key: "cmd-save-tab", section: "commands", label: t.palette.saveTab, icon: "check", run: saveActiveTab },
        // SSMS parity: write the active tab to a .sql file.
        { key: "cmd-save-file", section: "commands", label: t.palette.saveFile, icon: "folder", run: saveSqlFile },
        { key: "cmd-close-tab", section: "commands", label: t.palette.closeTab, icon: "x", run: closeActiveTab },
        {
          key: "cmd-toggle-comment",
          section: "commands",
          label: t.palette.toggleComment,
          icon: "minus",
          run: toggleCommentActive,
        },
        {
          key: "cmd-format-selection",
          section: "commands",
          label: t.palette.formatSelection,
          icon: "pencil",
          run: formatSelection,
        },
        { key: "cmd-format-document", section: "commands", label: t.palette.formatDocument, icon: "code", run: formatDocument },
        // R1.7: the prompt lives in EditorWorkspace (it names a live tab).
        {
          key: "cmd-save-bookmark",
          section: "commands",
          label: t.palette.saveBookmark,
          icon: "check",
          run: () => window.dispatchEvent(new CustomEvent("nv-save-bookmark")),
        },
      );
    }

    // R1.7: one restore entry per bookmark — selecting its connection,
    // opening the saved text and running it (restoreBookmark).
    for (const bm of bookmarks) {
      list.push({
        key: `cmd-bookmark-${bm.id}`,
        section: "commands",
        label: `${t.palette.bookmarkRestorePrefix}${bm.name}`,
        icon: "command",
        run: () => void restoreBookmark(bm),
      });
    }

    if (gridActive) {
      // M4 Stage F grid navigation — dispatch the events the mounted grid
      // listens for (focus its jump-to-row / filter field).
      list.push(
        {
          key: "cmd-grid-goto",
          section: "commands",
          label: t.palette.goToRow,
          icon: "search",
          run: () => window.dispatchEvent(new CustomEvent("nv-grid-goto-row")),
        },
        {
          key: "cmd-grid-filter",
          section: "commands",
          label: t.palette.filterGrid,
          icon: "search",
          run: () => window.dispatchEvent(new CustomEvent("nv-grid-filter")),
        },
      );
    }

    for (const c of state.connections) {
      list.push({
        key: `conn-${c.id}`,
        section: "connections",
        label: `${c.name}${c.host ? ` — ${c.host}` : ""}`,
        icon: "server",
        run: () => selectConnection(c.id),
      });
    }

    for (const m of selectModes(state)) {
      list.push({
        key: `mode-${m.id}`,
        section: "modes",
        label: `${t.palette.switchMode}: ${m.name}`,
        icon: "layers",
        run: () => void setMode(m.id),
      });
    }

    for (const theme of BUILTIN_THEMES) {
      list.push({
        key: `theme-${theme.id}`,
        section: "themes",
        label: `${t.palette.themes}: ${theme.name}`,
        icon: "palette",
        swatch: theme.dark.accent,
        run: () => void setThemeBase(theme.id),
      });
    }

    return list;
    // editorActive/gridActive: entries join/leave with the registries (Stage F).
  }, [state, editorActive, gridActive, bookmarks]);

  // I-4: recent items only when the search is empty; the main list then
  // excludes them so no entry appears twice.
  const recentItems = useMemo<PaletteItem[]>(() => {
    if (query.trim() !== "") return [];
    return recents
      .map((key) => items.find((i) => i.key === key))
      .filter((i): i is PaletteItem => i !== undefined)
      .map((i) => ({ ...i, section: "recent" as const }));
  }, [recents, items, query]);

  const filtered = useMemo(() => {
    const recentKeys = new Set(recentItems.map((i) => i.key));
    const base = items.filter((i) => !recentKeys.has(i.key));
    if (query.trim() === "") return [...recentItems, ...base];
    const scored = base
      .map((item) => ({ item, score: fuzzyMatch(query.trim(), item.label) }))
      .filter((x) => x.score !== null)
      .sort((a, b) => (b.score as number) - (a.score as number));
    return scored.map((x) => x.item);
  }, [items, query, recentItems]);

  // Audit #158: the cursor reset moved from a [query] effect into the
  // input's onChange (batched in the event — no cascading render). query is
  // only ever set there, so the two are equivalent.

  // Keep the active row scrolled into view.
  useEffect(() => {
    const el = document.querySelector(`[data-palette-index="${active}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [active, filtered]);

  function runItem(item: PaletteItem) {
    setRecents(pushRecent(item.key));
    item.run();
    requestClose();
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => (filtered.length === 0 ? 0 : (a + 1) % filtered.length));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => (filtered.length === 0 ? 0 : (a - 1 + filtered.length) % filtered.length));
    } else if (e.key === "Home") {
      // Audit #52: jump to the first result (list conventions).
      e.preventDefault();
      setActive(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setActive(filtered.length === 0 ? 0 : filtered.length - 1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const item = filtered[active];
      if (item) runItem(item);
    }
  }

  const sections = ["recent", "connections", "modes", "themes", "commands"] as const;

  return (
    <div
      className="nv-overlay palette-overlay"
      data-closing={state.paletteClosing ? "" : undefined}
      onClick={requestClose}
      onKeyDown={(e) => trapTab(e, cardRef.current)}
      onAnimationEnd={onAnimationEnd}
    >
      <div
        ref={cardRef}
        className="nv-palette"
        data-enter={partyEnter ? "party" : undefined}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={t.palette.title}
      >
        <div className="nv-palette-input">
          <Icon name="search" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.currentTarget.value);
              setActive(0); // audit #158: reset the cursor with the query
            }}
            onKeyDown={onKeyDown}
            placeholder={t.palette.placeholder}
            // Audit #72: the listbox pattern — the input publishes the active
            // option so screen readers announce it while typing/navigating.
            aria-activedescendant={
              filtered.length > 0 ? `nv-palette-opt-${active}` : undefined
            }
          />
        </div>

        <div className="nv-palette-results" role="listbox" aria-label={t.palette.resultsList}>
          {filtered.length === 0 && <p className="nv-palette-empty">{t.palette.noResults}</p>}
          {sections.map((section) => {
            const rows = filtered.filter((item) => item.section === section);
            if (rows.length === 0) return null;
            return (
              <div key={section} className="nv-palette-section" role="group" aria-label={t.palette[section]}>
                <div className="nv-palette-section-title">{t.palette[section]}</div>
                {rows.map((item) => {
                  const index = filtered.indexOf(item);
                  return (
                    <button
                      key={item.key}
                      data-palette-index={index}
                      // Audit #72: real listbox options with selection state.
                      role="option"
                      id={`nv-palette-opt-${index}`}
                      aria-selected={index === active}
                      className={index === active ? "nv-palette-item active" : "nv-palette-item"}
                      style={{ "--i": index } as CSSProperties}
                      onClick={() => runItem(item)}
                      onMouseEnter={() => setActive(index)}
                    >
                      {item.swatch ? (
                        <span
                          className="nv-palette-swatch"
                          style={{ background: item.swatch }}
                          aria-hidden="true"
                        />
                      ) : (
                        <Icon name={item.icon} />
                      )}
                      {query.trim() === "" ? (
                        item.label
                      ) : (
                        fuzzyHighlight(query.trim(), item.label).map((seg, si) =>
                          seg.hit ? (
                            <mark key={si} className="nv-palette-hit">
                              {seg.text}
                            </mark>
                          ) : (
                            seg.text
                          ),
                        )
                      )}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>

        <footer className="nv-palette-foot">
          <span className="nv-muted">{t.palette.hint}</span>
        </footer>
      </div>
    </div>
  );
}
