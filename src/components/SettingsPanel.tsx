/**
 * Settings panel: base theme + variant, density, fonts, saved schemes,
 * per-window token overrides (with inherited badges + clear), and custom
 * UI modes. Everything persists through the store into SQLite.
 */

import { useState } from "react";
import { en as t } from "../i18n/en";
import {
  applyScheme,
  clearWindowOverrides,
  deleteCustomMode,
  deleteScheme,
  saveCustomMode,
  saveScheme,
  selectActiveMode,
  setDensity,
  setFonts,
  setThemeBase,
  setThemeVariant,
  setWindowOverride,
  useApp,
  WINDOW_SCOPE,
} from "../state/store";
import { BUILTIN_THEMES, getBuiltinTheme } from "../theme/builtin";
import { currentVariant } from "../theme/engine";
import { resolveTheme } from "../theme/resolve";
import { TOKEN_KEYS } from "../theme/tokens";
import { Icon } from "./icons";

export default function SettingsPanel({ onClose }: { onClose: () => void }) {
  const state = useApp();
  const s = state.settings;
  const mode = selectActiveMode(state);

  const [schemeName, setSchemeName] = useState("");
  const [modeName, setModeName] = useState("");

  // Resolved theme for inherited-source badges.
  const base = getBuiltinTheme(s.theme.base);
  const resolved = resolveTheme(base, currentVariant(s.theme.variant), {
    window: s.theme.overrides[WINDOW_SCOPE],
  });
  const windowOverrides = s.theme.overrides[WINDOW_SCOPE] ?? {};

  return (
    <div className="nv-overlay" onClick={onClose}>
      <div
        className="nv-slide-over wide"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label={t.settings.title}
      >
        <header className="nv-slide-head">
          <h2>{t.settings.title}</h2>
          <button className="nv-icon-btn" onClick={onClose} aria-label={t.settings.close}>
            <Icon name="x" />
          </button>
        </header>

        <div className="nv-slide-body">
          <section>
            <h3>{t.theme.base}</h3>
            <div className="nv-theme-grid">
              {BUILTIN_THEMES.map((theme) => (
                <button
                  key={theme.id}
                  className={
                    s.theme.base === theme.id ? "nv-theme-card selected" : "nv-theme-card"
                  }
                  onClick={() => void setThemeBase(theme.id)}
                  title={theme.character}
                >
                  <span className="nv-theme-swatch" style={{ background: theme.dark.bg }}>
                    <span className="nv-theme-dot" style={{ background: theme.dark.accent }} />
                    <span className="nv-theme-dot" style={{ background: theme.dark.accentHover }} />
                  </span>
                  <span>{theme.name}</span>
                </button>
              ))}
            </div>

            <div className="nv-segmented" role="group" aria-label={t.theme.title}>
              <button
                className={s.theme.variant === "dark" ? "selected" : ""}
                onClick={() => void setThemeVariant("dark")}
              >
                <Icon name="moon" /> {t.theme.variantDark}
              </button>
              <button
                className={s.theme.variant === "light" ? "selected" : ""}
                onClick={() => void setThemeVariant("light")}
              >
                <Icon name="sun" /> {t.theme.variantLight}
              </button>
              <button
                className={s.theme.variant === "system" ? "selected" : ""}
                onClick={() => void setThemeVariant("system")}
              >
                <Icon name="monitor" /> {t.theme.variantSystem}
              </button>
            </div>

            <div className="nv-segmented" role="group" aria-label={t.theme.density}>
              <button
                className={s.density === "compact" ? "selected" : ""}
                onClick={() => void setDensity("compact")}
              >
                {t.theme.densityCompact}
              </button>
              <button
                className={s.density === "comfortable" ? "selected" : ""}
                onClick={() => void setDensity("comfortable")}
              >
                {t.theme.densityComfortable}
              </button>
            </div>
          </section>

          <section>
            <h3>{t.theme.schemes}</h3>
            {s.theme.schemes.length === 0 && <p className="nv-muted">—</p>}
            <ul className="nv-scheme-list">
              {s.theme.schemes.map((scheme) => (
                <li key={scheme.id}>
                  <span>{scheme.name}</span>
                  <button className="nv-btn sm" onClick={() => void applyScheme(scheme.id)}>
                    {t.theme.applyScheme}
                  </button>
                  <button
                    className="nv-btn danger sm"
                    onClick={() => void deleteScheme(scheme.id)}
                    aria-label={t.theme.deleteScheme}
                  >
                    <Icon name="trash" size={12} />
                  </button>
                </li>
              ))}
            </ul>
            <div className="nv-inline-form">
              <input
                value={schemeName}
                onChange={(e) => setSchemeName(e.currentTarget.value)}
                placeholder={t.theme.schemeName}
              />
              <button
                className="nv-btn sm"
                disabled={schemeName.trim() === ""}
                onClick={() => {
                  void saveScheme(schemeName.trim());
                  setSchemeName("");
                }}
              >
                {t.theme.saveScheme}
              </button>
            </div>
          </section>

          <section>
            <h3>{t.theme.overrides}</h3>
            <p className="nv-hint">{t.theme.overridesHint}</p>
            <div className="nv-override-list">
              {TOKEN_KEYS.map((key) => {
                const overridden = windowOverrides[key] !== undefined;
                const effective = overridden ? (windowOverrides[key] as string) : resolved.tokens[key];
                return (
                  <div key={key} className={overridden ? "nv-override-row set" : "nv-override-row"}>
                    <span className="nv-override-name">
                      {key}
                      {!overridden && <em className="nv-badge">{t.theme.inherited}</em>}
                    </span>
                    <input
                      type="color"
                      value={toColorInput(effective)}
                      onChange={(e) => void setWindowOverride(key, e.currentTarget.value)}
                      aria-label={t.theme.overrideColor}
                    />
                    <button
                      className="nv-btn sm"
                      disabled={!overridden}
                      onClick={() => void setWindowOverride(key, null)}
                      aria-label={t.theme.clear}
                    >
                      <Icon name="x" size={12} />
                    </button>
                  </div>
                );
              })}
            </div>
            <button
              className="nv-btn sm"
              disabled={Object.keys(windowOverrides).length === 0}
              onClick={() => void clearWindowOverrides()}
            >
              {t.theme.clearAll}
            </button>
          </section>

          <section>
            <h3>{t.theme.fonts}</h3>
            <label className="nv-field">
              <span>{t.theme.uiFont}</span>
              <input
                value={s.fonts.ui}
                onChange={(e) => void setFonts({ ...s.fonts, ui: e.currentTarget.value })}
              />
            </label>
            <label className="nv-field">
              <span>{t.theme.editorFont}</span>
              <input
                value={s.fonts.editor}
                onChange={(e) => void setFonts({ ...s.fonts, editor: e.currentTarget.value })}
              />
            </label>
            <div className="nv-field-row">
              <label className="nv-field">
                <span>{t.theme.editorSize}</span>
                <input
                  type="number"
                  min={8}
                  max={48}
                  value={s.fonts.editorSize}
                  onChange={(e) =>
                    void setFonts({ ...s.fonts, editorSize: Number(e.currentTarget.value) })
                  }
                />
              </label>
              <label className="nv-field">
                <span>{t.theme.lineHeight}</span>
                <input
                  type="number"
                  min={1}
                  max={3}
                  step={0.1}
                  value={s.fonts.lineHeight}
                  onChange={(e) =>
                    void setFonts({ ...s.fonts, lineHeight: Number(e.currentTarget.value) })
                  }
                />
              </label>
            </div>
          </section>

          <section>
            <h3>{t.modes.title}</h3>
            <ul className="nv-mode-list">
              {state.customs.map((custom) => (
                <li key={custom.id}>
                  <span>{custom.name}</span>
                  <button
                    className="nv-btn danger sm"
                    onClick={() => void deleteCustomMode(custom.id)}
                    aria-label={t.modes.delete}
                  >
                    <Icon name="trash" size={12} />
                  </button>
                </li>
              ))}
              {state.customs.length === 0 && <li className="nv-muted">—</li>}
            </ul>
            <div className="nv-inline-form">
              <input
                value={modeName}
                onChange={(e) => setModeName(e.currentTarget.value)}
                placeholder={t.modes.saveName}
              />
              <button
                className="nv-btn sm"
                disabled={modeName.trim() === ""}
                onClick={() => {
                  void saveCustomMode(modeName.trim(), mode);
                  setModeName("");
                }}
              >
                {t.modes.save}
              </button>
            </div>
          </section>
        </div>

        <footer className="nv-slide-foot">
          <button className="nv-btn primary" onClick={onClose}>
            {t.settings.close}
          </button>
        </footer>
      </div>
    </div>
  );
}

/**
 * Color inputs only accept #rrggbb. Token values may be rgba(...) or other
 * formats; fall back to the token's hex-ish prefix so editing still works.
 */
function toColorInput(value: string): string {
  const m = /^#([0-9a-f]{6})$/i.exec(value.trim());
  if (m) return `#${m[1]}`;
  const short = /^#([0-9a-f]{3})$/i.exec(value.trim());
  if (short) {
    const h = short[1];
    return `#${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`;
  }
  return "#808080";
}