/**
 * Menu bar: renders the data-driven model from ../menus/model.ts.
 *
 * Interaction contract (standard desktop menu behaviour):
 * - click a section opens its dropdown CLEAN — no row pre-highlighted (the
 *   keyboard cursor stays parked); clicking it again closes it;
 * - hovering another section WHILE a dropdown is open switches to it, also
 *   clean;
 * - outside click closes;
 * - keyboard: Alt/F10 focuses the bar, Alt+<letter> opens the matching top
 *   menu from ANY focus position (#113, native expectation Alt+F = File),
 *   ←/→ moves between sections, ↓/Enter
 *   opens one with the cursor on the first runnable item, ↑/↓ move the
 *   cursor (from a parked cursor: ↓ -> first, ↑ -> last runnable), Enter
 *   runs the cursor item (falling back to the first runnable when parked),
 *   Home/End jump to the first/last runnable item (#88), a typed letter jumps
 *   to the next item whose label starts with it (#87), and Escape closes and
 *   returns focus to the bar.
 * - each dropdown anchors to its OWN section button (left edges align), the
 *   way desktop menus do — never to the window edge.
 *
 * The renderer knows nothing about specific menus — future milestones only
 * extend the model. Window-menu state (Maximize vs Restore) is the one live
 * value, fetched when that menu opens.
 */

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { en as t } from "../i18n/en";
import {
  deleteConnection,
  openAbout,
  openImport,
  openManager,
  openPalette,
  openPanelPicker,
  openSettings,
  selectActiveMode,
  selectConnection,
  setMode,
  store,
  testConnection,
  useApp,
} from "../state/store";
import { dockActivate, dockActivateType, dockEnsure, saveArrangementToMode, useDockStore } from "../dock/dockStore";
import { PANEL_ID } from "../dock/layout";
import { checkForUpdates } from "../updates";
import { buildMenu, type MenuActions, type MenuCommand } from "../menus/model";
import {
  copyActive,
  cutActive,
  findActive,
  formatDocument,
  formatSelection,
  pasteActive,
  redoActive,
  runAll,
  runQuery,
  saveActiveTab,
  selectAllActive,
  toggleCommentActive,
  undoActive,
} from "../editor/actions";
import { newTab } from "../editor/workspace";
import { openSqlFile, saveSqlFile } from "../editor/fileActions";
import { confirm as dialogConfirm } from "@tauri-apps/plugin-dialog";
import { useActiveEditor } from "../editor/activeEditor";
import { useGridStore } from "../editor/gridStore";
import {
  closeWindow,
  isWindowMaximized,
  minimizeWindow,
  reloadWebview,
  toggleMaximizeWindow,
} from "../util/window";

/** Index of the first runnable item, or -1 when the list has none. */
function firstRunnable(commands: MenuCommand[]): number {
  return commands.findIndex((c) => c.role !== "separator" && c.enabled !== false && c.run);
}

/** Audit #64: stable DOM id for the menuitem at `idx` in section `sectionId`
 *  (used for aria-activedescendant on the open role=menu list). */
function menuItemId(sectionId: string, idx: number): string {
  return `nv-menuitem-${sectionId}-${idx}`;
}

/** Index of the last runnable item, or -1 when the list has none. */
function lastRunnable(commands: MenuCommand[]): number {
  for (let i = commands.length - 1; i >= 0; i--) {
    const c = commands[i];
    if (c.role !== "separator" && c.enabled !== false && c.run) return i;
  }
  return -1;
}

/** Move the dropdown cursor by `delta`, wrapping and skipping separators
 *  and disabled items. Stays put when nothing runnable exists. */
function stepCursor(commands: MenuCommand[], from: number, delta: number): number {
  const n = commands.length;
  let i = from;
  for (let step = 0; step < n; step++) {
    i = (i + delta + n) % n;
    const c = commands[i];
    if (c.role !== "separator" && c.enabled !== false && c.run) return i;
  }
  return from;
}

export default function MenuBar() {
  const state = useApp();
  const selectedId = state.selectedConnectionId;
  // Editor-menu enablement: buildMenu reads the registry synchronously, this
  // subscription forces a rebuild whenever it changes (see menus/model.ts).
  const editorActive = useActiveEditor();
  // M4 Stage F: same pattern for grid-document gating (View → Go to Row /
  // Filter Grid light up while a grid document exists). The returned state
  // object is a fresh reference on every store change, so it doubles as the
  // sections-memo dependency that forces buildMenu to re-read hasGridDoc().
  const gridState = useGridStore();
  // Audit #142: dock-panel checkmarks (View > Query History / Snippets / Query
  // Log) read dockStore synchronously in buildMenu; this subscription forces
  // the rebuild whenever a panel opens or closes.
  const dockState = useDockStore();

  const [openId, setOpenId] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [activeIdx, setActiveIdx] = useState(0);
  const [maximized, setMaximized] = useState(false);

  // True while the open dropdown was opened by HOVER-switching. A click on
  // that header must NOT toggle it closed (hover already switched to it —
  // clicking the second menu should leave that menu open); only a
  // click-opened dropdown toggles on a second click of the same header.
  const hoverSwitchedRef = useRef(false);

  const barRef = useRef<HTMLDivElement>(null);
  const sectionBtns = useRef<Map<string, HTMLButtonElement>>(new Map());

  const actions: MenuActions = useMemo(
    () => ({
      newConnection: () => openManager(null),
      // Audit #43: File > New query — same body as the palette entry (create a
      // tab on the selection, surface the editor panel). Reads through the
      // store at click time so the memo can't go stale. Audit #110: also
      // clear a selected tree node so the workspace/tab strip is visible —
      // NodeDetail would otherwise cover the brand-new tab. Dead-end fix:
      // dockActivateType re-creates the closed built-in panel (a bare
      // dockActivate throws "unknown panel id" when the user closed it).
      newQuery: () => {
        const id = store.getState().selectedConnectionId;
        if (id !== null) {
          selectConnection(id);
          newTab(id);
          dockActivateType("queryEditor");
        }
      },
      openManager: () => openManager(null),
      openSettings: () => openSettings(),
      openPalette: () => openPalette(),
      openAbout: () => openAbout(),
      openPanel: () => openPanelPicker(),
      checkUpdates: () => void checkForUpdates(),
      setMode: (id) => void setMode(id),
      // Audit #45: Tools > Delete connection confirms natively (menu items
      // have no room for the inline two-step the sidebar/manager use). The
      // name is read at click time; a dangling selection falls back to the
      // plain label.
      deleteSelected: () => {
        const st = store.getState();
        const id = st.selectedConnectionId;
        if (id === null) return;
        const conn = st.connections.find((c) => c.id === id);
        const msg = conn
          ? t.menu.deleteConnectionConfirm.replace("{name}", conn.name)
          : t.menu.deleteConnection;
        void (async () => {
          let accepted: boolean;
          try {
            accepted = await dialogConfirm(msg);
          } catch {
            // Audit #117: a dead Tauri dialog plugin must not kill the flow —
            // fall back to the webview-native confirm (Tauri shims both to the
            // same plugin, so this only fires when the plugin itself fails).
            accepted = window.confirm(msg);
          }
          if (!accepted) return;
          try {
            await deleteConnection(id);
          } catch (e) {
            // Audit #117: delete failures were unhandled rejections with zero
            // feedback; alert like the update flow does (audit #61 precedent).
            window.alert(
              typeof e === "string" ? e : e instanceof Error ? e.message : String(e),
            );
          }
        })();
      },
      testSelected: () => {
        if (selectedId) void testConnection(selectedId);
      },
      reload: reloadWebview,
      minimize: () => void minimizeWindow(),
      toggleMaximize: () => void toggleMaximizeWindow(),
      closeWindow: () => void closeWindow(),
      // M3 Stage F editor commands — registry-gated no-ops when no tab is open.
      undo: undoActive,
      redo: redoActive,
      cut: cutActive,
      copy: copyActive,
      paste: pasteActive,
      selectAll: selectAllActive,
      find: findActive,
      toggleComment: toggleCommentActive,
      formatSelection: formatSelection,
      formatDocument: formatDocument,
      runQuery: runQuery,
      runAll: runAll,
      // M4 Stage F — grid navigation: dispatch the window events the mounted
      // grid listens for (focus its jump-to-row / filter field).
      gridGoToRow: () => window.dispatchEvent(new CustomEvent("nv-grid-goto-row")),
      gridFilter: () => window.dispatchEvent(new CustomEvent("nv-grid-filter")),
      // M5 Stage F — persist the live dock arrangement into the active mode
      // (View menu); reads through store.getState() so the memo never goes stale.
      saveArrangement: () => void saveArrangementToMode(selectActiveMode(store.getState()).id),
      // M7 Stage D — CSV import wizard (Tools menu; connection-gated).
      importCsv: () => openImport(),
      // SSMS parity — File > Open / Save file (.sql round-trip). Open reads the
      // selection from the store at click time so the closure can't go stale.
      openFile: () => void openSqlFile(store.getState().selectedConnectionId),
      saveFileAs: () => void saveSqlFile(),
      // Audit #80: File > Save — persist the active editor tab now.
      saveTab: saveActiveTab,
      // M8 Stage B — opt-in dock panels (View menu + palette).
      openHistory: () => {
        dockEnsure(PANEL_ID.history, "history", t.menu.queryHistory);
        dockActivate(PANEL_ID.history);
      },
      openSnippets: () => {
        dockEnsure(PANEL_ID.snippets, "snippets", t.menu.snippets);
        dockActivate(PANEL_ID.snippets);
      },
      openQueryLog: () => {
        dockEnsure(PANEL_ID.queryLog, "queryLog", t.menu.queryLog);
        dockActivate(PANEL_ID.queryLog);
      },
      // R1.3 — Template Explorer (SSMS-style categorized template tree).
      openTemplateExplorer: () => {
        dockEnsure(PANEL_ID.templateExplorer, "templateExplorer", t.menu.templateExplorer);
        dockActivate(PANEL_ID.templateExplorer);
      },
      // R2.1 — Execution Plan viewer (estimated plans from the plan store).
      openPlanViewer: () => {
        dockEnsure(PANEL_ID.planViewer, "planViewer", t.menu.executionPlan);
        dockActivate(PANEL_ID.planViewer);
      },
      // R2.4 — Query Store panel (top queries, regressions, forced plans).
      openQueryStore: () => {
        dockEnsure(PANEL_ID.queryStore, "queryStore", t.menu.queryStore);
        dockActivate(PANEL_ID.queryStore);
      },
      // R2.5 — Index management panel (list, create/edit, rebuild/reorganize/drop).
      openIndexes: () => {
        dockEnsure(PANEL_ID.indexes, "indexes", t.menu.indexes);
        dockActivate(PANEL_ID.indexes);
      },
      // R2.6 — Statistics management panel (list/create/update/drop per table).
      openStats: () => {
        dockEnsure(PANEL_ID.stats, "stats", t.menu.stats);
        dockActivate(PANEL_ID.stats);
      },
      // R2.7 — Database tuning advisor (missing-index suggestions + apply).
      openTuning: () => {
        dockEnsure(PANEL_ID.tuning, "tuning", t.menu.tuning);
        dockActivate(PANEL_ID.tuning);
      },
      // R2.8 — Active session monitor (sp_whoisactive-style list + kill).
      openSessions: () => {
        dockEnsure(PANEL_ID.sessions, "sessions", t.menu.sessions);
        dockActivate(PANEL_ID.sessions);
      },
      // R2.10 — Slow queries from the plan cache (top-N by total elapsed).
      openSlowQueries: () => {
        dockEnsure(PANEL_ID.slowQueries, "slowQueries", t.menu.slowQueries);
        dockActivate(PANEL_ID.slowQueries);
      },
      // R3.2 — Object Explorer Details (SSMS F7: tabular view of the tree node).
      openObjectDetails: () => {
        dockEnsure(PANEL_ID.objectDetails, "objectDetails", t.menu.objectDetails);
        dockActivate(PANEL_ID.objectDetails);
      },
    }),
    [selectedId],
  );

  // Live Maximize/Restore label: only fetched while the Window menu is open.
  useEffect(() => {
    if (openId !== "window") return;
    let alive = true;
    void isWindowMaximized().then((m) => {
      if (alive) setMaximized(m);
    });
    return () => {
      alive = false;
    };
  }, [openId]);

  // Model for render + keyboard: hidden commands filtered, window label live.
  const sections = useMemo(() => {
    return buildMenu(state, actions, t).map((sec) => ({
      ...sec,
      commands: sec.commands
        .filter((c) => c.visible !== false)
        .map((c) =>
          c.id === "window.maximize"
            ? { ...c, label: maximized ? t.menu.restore : t.menu.maximize }
            : c,
        ),
    }));
    // editorActive: rebuild when the registry gains/loses an editor (Stage F).
    // gridState: rebuild when a grid document appears/disappears so the
    // hasGridDoc() gate in buildMenu stays live.
    // dockState: audit #142 — rebuild so panel checkmarks track open/close.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, actions, maximized, editorActive, gridState, dockState]);

  /** Open a section. `parked` leaves the keyboard cursor off — mouse-opened
   *  menus open clean (no row highlighted), the way native desktop menus do.
   *  Keyboard-opened sections get the cursor on the first runnable item so
   *  Enter works immediately. */
  function openSection(id: string, parked: boolean): void {
    setOpenId(id);
    setFocusId(id);
    const sec = sections.find((s) => s.id === id);
    setActiveIdx(parked ? -1 : firstRunnable(sec?.commands ?? []));
  }

  function closeAndRefocus(id: string | null): void {
    setOpenId(null);
    hoverSwitchedRef.current = false;
    if (id) sectionBtns.current.get(id)?.focus();
  }

  /** Audit #113: Alt+<letter> → the section whose label starts with that
   *  letter (case-insensitive). All six labels (File/Edit/View/Tools/Window/
   *  Help) start with distinct letters, so the mapping is unambiguous. */
  function sectionForAltLetter(k: string): string | undefined {
    const ch = k.toLowerCase();
    return sections.find((s) => (s.label ?? "").trim().toLowerCase().startsWith(ch))?.id;
  }

  function runCommand(cmd: MenuCommand): void {
    const section = openId;
    setOpenId(null);
    hoverSwitchedRef.current = false;
    cmd.run?.();
    // Refocus the section button ONLY when focus did not already move — e.g.
    // a grid doc that synchronously focused its own input in response to an
    // nv-grid-* event (M4 Stage F). Otherwise this steals the command's focus.
    const active = document.activeElement;
    const inDropdown = active instanceof Element && active.closest(".nv-menu-dropdown") !== null;
    if (section && (active === null || active === document.body || inDropdown)) {
      sectionBtns.current.get(section)?.focus();
    }
  }

  // Outside click closes the open dropdown.
  useEffect(() => {
    if (!openId) return;
    function onDown(e: MouseEvent): void {
      const bar = barRef.current;
      if (bar && !bar.contains(e.target as Node)) {
        setOpenId(null);
        hoverSwitchedRef.current = false;
      }
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [openId]);

  // Audit #42: Alt/F10 must reach the menu bar from ANY focus position —
  // Monaco, the tree and the grids consume keys before the bar's own
  // onKeyDown ever sees them. This window-level capture listener mirrors the
  // in-bar branch (focus the first section button); events originating inside
  // the bar are left to onBarKeyDown, and Alt+modifier chords (AltGr, Ctrl+Alt)
  // plus auto-repeats are ignored so held keys never steal focus back.
  useEffect(() => {
    // NB: `KeyboardEvent` is React's generic type in this module (imported
    // above) — the window listener gets the DOM global explicitly.
    function onGlobalKey(e: globalThis.KeyboardEvent): void {
      const k = e.key;
      const bare = k === "F10" || (k === "Alt" && !e.ctrlKey && !e.metaKey);
      // Audit #113: Alt+<letter> from ANY focus position opens the matching
      // top menu (native expectation: Alt+F opens File). AltGr / Ctrl+Alt
      // chords are ignored, exactly like the bare-Alt path.
      const chord = k.length === 1 && e.altKey && !e.ctrlKey && !e.metaKey;
      if (!bare && !chord) return;
      if (e.repeat) return;
      const bar = barRef.current;
      if (bar !== null && e.target instanceof Node && bar.contains(e.target)) return;
      const id = chord ? sectionForAltLetter(k) : sections[0]?.id;
      if (id === undefined) return;
      e.preventDefault();
      e.stopPropagation();
      if (chord) openSection(id, false); // keyboard-open: cursor on first item
      sectionBtns.current.get(id)?.focus();
    }
    window.addEventListener("keydown", onGlobalKey, true);
    return () => window.removeEventListener("keydown", onGlobalKey, true);
    // Audit #157: openSection and sectionForAltLetter are plain functions
    // that read `sections` (plus stable setters) — the listed dep covers
    // them transitively: every sections rebuild re-subscribes with the fresh
    // closures, so no stale state can survive.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sections]);

  function onBarKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
    const k = e.key;

    if (k === "Escape") {
      if (openId) {
        e.preventDefault();
        closeAndRefocus(openId);
      }
      return;
    }

    if (k === "F10" || (k === "Alt" && !e.ctrlKey && !e.metaKey)) {
      e.preventDefault();
      if (openId) closeAndRefocus(openId);
      else sectionBtns.current.get(sections[0]?.id ?? "")?.focus();
      return;
    }

    if (k.length === 1 && e.altKey && !e.ctrlKey && !e.metaKey) {
      // Audit #113: Alt+<letter> in the bar opens (or switches to) the
      // matching section; pressing it on the already-open section closes.
      const id = sectionForAltLetter(k);
      if (id === undefined) return;
      e.preventDefault();
      if (openId === id) closeAndRefocus(id);
      else {
        openSection(id, false); // keyboard-open: cursor on first runnable
        sectionBtns.current.get(id)?.focus();
      }
      return;
    }

    if (!openId) {
      const ids = sections.map((s) => s.id);
      const at = focusId ? ids.indexOf(focusId) : -1;
      if (k === "ArrowRight" || k === "ArrowLeft") {
        e.preventDefault();
        const dir = k === "ArrowRight" ? 1 : -1;
        const next = ids[(at + dir + ids.length) % ids.length] ?? ids[0];
        if (next) sectionBtns.current.get(next)?.focus();
      } else if (k === "ArrowDown" || k === "Enter" || k === " ") {
        e.preventDefault();
        openSection(at >= 0 && ids[at] ? ids[at] : (ids[0] ?? ""), false);
      }
      return;
    }

    const sec = sections.find((s) => s.id === openId);
    if (!sec) return;
    const cmds = sec.commands;

    if (k === "ArrowDown" || k === "ArrowUp") {
      e.preventDefault();
      if (activeIdx < 0) {
        // Cursor parked: ↓ enters at the first runnable item, ↑ at the last.
        setActiveIdx(k === "ArrowDown" ? firstRunnable(cmds) : lastRunnable(cmds));
      } else {
        setActiveIdx(stepCursor(cmds, activeIdx, k === "ArrowDown" ? 1 : -1));
      }
    } else if (k === "ArrowLeft" || k === "ArrowRight") {
      e.preventDefault();
      const ids = sections.map((s) => s.id);
      const at = ids.indexOf(openId);
      const dir = k === "ArrowRight" ? 1 : -1;
      const next = ids[(at + dir + ids.length) % ids.length];
      if (next) {
        openSection(next, true); // switch clean, like native menus
        sectionBtns.current.get(next)?.focus();
      }
    } else if (k === "Enter" || k === " ") {
      e.preventDefault();
      // A parked cursor falls back to the first runnable item.
      const idx = activeIdx >= 0 ? activeIdx : firstRunnable(cmds);
      const c = cmds[idx];
      if (c && c.role !== "separator" && c.enabled !== false && c.run) runCommand(c);
    } else if (k === "Home" || k === "End") {
      // Audit #88: Home/End jump the cursor to the first/last runnable item
      // (separators and disabled items skipped), matching native menus.
      e.preventDefault();
      setActiveIdx(k === "Home" ? firstRunnable(cmds) : lastRunnable(cmds));
    } else if (k.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // Audit #87: type-ahead — typing a letter in an open dropdown jumps to
      // the NEXT runnable item whose label starts with it (case-insensitive,
      // wrapping; from a parked cursor it scans from the top). No match
      // leaves the cursor untouched.
      e.preventDefault();
      const ch = k.toLowerCase();
      const n = cmds.length;
      const from = activeIdx >= 0 ? activeIdx : -1;
      for (let step = 1; step <= n; step += 1) {
        const i = (((from + step) % n) + n) % n;
        const c = cmds[i];
        if (c === undefined) continue;
        if (
          c.role !== "separator" &&
          c.enabled !== false &&
          c.run &&
          (c.label ?? "").trim().toLowerCase().startsWith(ch)
        ) {
          setActiveIdx(i);
          break;
        }
      }
    }
  }

  return (
    <div
      className="nv-menubar"
      ref={barRef}
      role="menubar"
      aria-label={t.menu.file}
      onKeyDown={onBarKeyDown}
    >
      {sections.map((sec) => (
        // One wrapper per section: the dropdown anchors to its own label
        // (position: relative on the wrapper), never to the window edge.
        <div className="nv-menu-section" key={sec.id}>
          <button
            ref={(el) => {
              if (el) sectionBtns.current.set(sec.id, el);
              else sectionBtns.current.delete(sec.id);
            }}
            className="nv-menubar-item"
            data-open={openId === sec.id ? "" : undefined}
            aria-haspopup="menu"
            aria-expanded={openId === sec.id}
            onClick={() => {
              if (openId === sec.id && !hoverSwitchedRef.current) {
                setOpenId(null); // click-opened dropdown: second click closes
                return;
              }
              hoverSwitchedRef.current = false;
              openSection(sec.id, true); // mouse-open: clean, no highlight
            }}
            onMouseEnter={() => {
              // Hover-switching only while a dropdown is already open.
              if (openId && openId !== sec.id) {
                hoverSwitchedRef.current = true;
                openSection(sec.id, true);
              }
            }}
            onFocus={() => setFocusId(sec.id)}
          >
            {sec.label}
          </button>

          {openId === sec.id ? (
            <div
              className="nv-menu-dropdown"
              role="menu"
              aria-label={sec.label}
              // Audit #64: the keyboard cursor is published to screen readers
              // via aria-activedescendant (mouse-opened menus park the cursor,
              // so nothing is announced until a key/hover moves it).
              aria-activedescendant={
                activeIdx >= 0 ? menuItemId(sec.id, activeIdx) : undefined
              }
            >
              {sec.commands.map((c, i) =>
                c.role === "separator" ? (
                  <div key={c.id} className="nv-menu-sep" role="separator" />
                ) : (
                  <button
                    key={c.id}
                    id={menuItemId(sec.id, i)}
                    className="nv-menu-item"
                    role="menuitem"
                    data-active={i === activeIdx ? "" : undefined}
                    disabled={c.enabled === false}
                    aria-checked={c.checked}
                    onClick={() => runCommand(c)}
                    onMouseEnter={() => setActiveIdx(i)}
                  >
                    <span className="nv-menu-check" aria-hidden="true">
                      {c.checked ? "✓" : ""}
                    </span>
                    <span className="nv-menu-label">{c.label}</span>
                    {c.shortcut ? <span className="nv-menu-shortcut">{c.shortcut}</span> : null}
                  </button>
                ),
              )}
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}
