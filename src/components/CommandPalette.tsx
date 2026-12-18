/**
 * Command palette (Ctrl+K / Cmd+K): the primary navigation surface, and the
 * ONLY navigation in Minimal mode (docs/ui-design.md). Fuzzy search across
 * connections, modes, themes, and commands; full keyboard operation.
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
  requestClosePalette,
} from "../state/store";
import { BUILTIN_THEMES } from "../theme/builtin";
import { fuzzyMatch } from "../util/fuzzy";
import { Icon, type IconName } from "./icons";
import { useEnterMotion, useOverlayClose } from "./overlay-motion";

interface PaletteItem {
  key: string;
  section: "connections" | "modes" | "themes" | "commands";
  label: string;
  icon: IconName;
  /** Optional color dot rendered in place of the icon (theme rows). */
  swatch?: string;
  run: () => void;
}

export default function CommandPalette({ onClose }: { onClose: () => void }) {
  const state = useApp();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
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
    );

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
  }, [state]);

  const filtered = useMemo(() => {
    if (query.trim() === "") return items;
    const scored = items
      .map((item) => ({ item, score: fuzzyMatch(query.trim(), item.label) }))
      .filter((x) => x.score !== null)
      .sort((a, b) => (b.score as number) - (a.score as number));
    return scored.map((x) => x.item);
  }, [items, query]);

  useEffect(() => {
    setActive(0);
  }, [query]);

  // Keep the active row scrolled into view.
  useEffect(() => {
    const el = document.querySelector(`[data-palette-index="${active}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [active, filtered]);

  function runItem(item: PaletteItem) {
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
    } else if (e.key === "Enter") {
      e.preventDefault();
      const item = filtered[active];
      if (item) runItem(item);
    }
  }

  const sections = ["connections", "modes", "themes", "commands"] as const;

  return (
    <div
      className="nv-overlay palette-overlay"
      data-closing={state.paletteClosing ? "" : undefined}
      onClick={requestClose}
      onAnimationEnd={onAnimationEnd}
    >
      <div
        className="nv-palette"
        data-enter={partyEnter ? "party" : undefined}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
      >
        <div className="nv-palette-input">
          <Icon name="search" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
            onKeyDown={onKeyDown}
            placeholder={t.palette.placeholder}
          />
        </div>

        <div className="nv-palette-results">
          {filtered.length === 0 && <p className="nv-palette-empty">{t.palette.noResults}</p>}
          {sections.map((section) => {
            const rows = filtered.filter((item) => item.section === section);
            if (rows.length === 0) return null;
            return (
              <div key={section} className="nv-palette-section">
                <div className="nv-palette-section-title">{t.palette[section]}</div>
                {rows.map((item) => {
                  const index = filtered.indexOf(item);
                  return (
                    <button
                      key={item.key}
                      data-palette-index={index}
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
                      {item.label}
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