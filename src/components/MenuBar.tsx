/**
 * Menu bar: renders the data-driven model from ../menus/model.ts.
 *
 * Interaction contract (standard desktop menu behaviour):
 * - click a section opens its dropdown; clicking it again closes it;
 * - hovering another section WHILE a dropdown is open switches to it;
 * - outside click closes;
 * - keyboard: Alt/F10 focuses the bar, ←/→ moves between sections, ↓/Enter
 *   opens one, ↑/↓ move the cursor, Enter runs, Escape closes and returns
 *   focus to the bar.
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
  openManager,
  openPalette,
  openSettings,
  setMode,
  testConnection,
  toggleSidebarCollapsed,
  useApp,
} from "../state/store";
import { buildMenu, type MenuActions, type MenuCommand } from "../menus/model";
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

  const [openId, setOpenId] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [activeIdx, setActiveIdx] = useState(0);
  const [maximized, setMaximized] = useState(false);

  const barRef = useRef<HTMLDivElement>(null);
  const sectionBtns = useRef<Map<string, HTMLButtonElement>>(new Map());

  const actions: MenuActions = useMemo(
    () => ({
      newConnection: () => openManager(null),
      openManager: () => openManager(null),
      openSettings: () => openSettings(),
      openPalette: () => openPalette(),
      openAbout: () => openAbout(),
      toggleSidebar: () => void toggleSidebarCollapsed(),
      setMode: (id) => void setMode(id),
      deleteSelected: () => {
        if (selectedId) void deleteConnection(selectedId);
      },
      testSelected: () => {
        if (selectedId) void testConnection(selectedId);
      },
      reload: reloadWebview,
      minimize: () => void minimizeWindow(),
      toggleMaximize: () => void toggleMaximizeWindow(),
      closeWindow: () => void closeWindow(),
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
  }, [state, actions, maximized]);

  function openSection(id: string): void {
    setOpenId(id);
    setFocusId(id);
    const sec = sections.find((s) => s.id === id);
    setActiveIdx(firstRunnable(sec?.commands ?? []));
  }

  function closeAndRefocus(id: string | null): void {
    setOpenId(null);
    if (id) sectionBtns.current.get(id)?.focus();
  }

  function runCommand(cmd: MenuCommand): void {
    const section = openId;
    setOpenId(null);
    cmd.run?.();
    if (section) sectionBtns.current.get(section)?.focus();
  }

  // Outside click closes the open dropdown.
  useEffect(() => {
    if (!openId) return;
    function onDown(e: MouseEvent): void {
      const bar = barRef.current;
      if (bar && !bar.contains(e.target as Node)) setOpenId(null);
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [openId]);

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
        openSection(at >= 0 && ids[at] ? ids[at] : (ids[0] ?? ""));
      }
      return;
    }

    const sec = sections.find((s) => s.id === openId);
    if (!sec) return;
    const cmds = sec.commands;

    if (k === "ArrowDown" || k === "ArrowUp") {
      e.preventDefault();
      setActiveIdx(stepCursor(cmds, activeIdx, k === "ArrowDown" ? 1 : -1));
    } else if (k === "ArrowLeft" || k === "ArrowRight") {
      e.preventDefault();
      const ids = sections.map((s) => s.id);
      const at = ids.indexOf(openId);
      const dir = k === "ArrowRight" ? 1 : -1;
      const next = ids[(at + dir + ids.length) % ids.length];
      if (next) {
        openSection(next);
        sectionBtns.current.get(next)?.focus();
      }
    } else if (k === "Enter" || k === " ") {
      e.preventDefault();
      const c = cmds[activeIdx];
      if (c && c.role !== "separator" && c.enabled !== false && c.run) runCommand(c);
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
        <button
          key={sec.id}
          ref={(el) => {
            if (el) sectionBtns.current.set(sec.id, el);
            else sectionBtns.current.delete(sec.id);
          }}
          className="nv-menubar-item"
          data-open={openId === sec.id ? "" : undefined}
          aria-haspopup="menu"
          aria-expanded={openId === sec.id}
          onClick={() => {
            if (openId === sec.id) setOpenId(null);
            else openSection(sec.id);
          }}
          onMouseEnter={() => {
            // Hover-switching only while a dropdown is already open.
            if (openId && openId !== sec.id) openSection(sec.id);
          }}
          onFocus={() => setFocusId(sec.id)}
        >
          {sec.label}
        </button>
      ))}

      {(() => {
        const sec = sections.find((s) => s.id === openId);
        if (!sec) return null;
        return (
          <div className="nv-menu-dropdown" role="menu" aria-label={sec.label}>
            {sec.commands.map((c, i) =>
              c.role === "separator" ? (
                <div key={c.id} className="nv-menu-sep" role="separator" />
              ) : (
                <button
                  key={c.id}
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
        );
      })()}
    </div>
  );
}