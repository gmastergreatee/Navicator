/**
 * Settings panel: base theme + variant, density, fonts, saved schemes,
 * per-window token overrides (with inherited badges + clear), and custom
 * UI modes. Everything persists through the store into SQLite.
 */

import { useEffect, useRef, useState } from "react";
import { en as t } from "../i18n/en";
import {
  applyScheme,
  clearWindowOverrides,
  deleteCustomMode,
  deleteScheme,
  previewThemeBase,
  resetSettings,
  saveCustomMode,
  saveScheme,
  selectActiveMode,
  setDensity,
  setFonts,
  setMotion,
  setThemeBase,
  setThemeVariant,
  setWindowOverride,
  setShowSystemObjects,
  setWelcomeEnabled,
  setWheelScrollTabs,
  setWheelScrollInvert,
  setHistoryEnabled,
  setHistoryCap,
  setWordWrap,
  setAutoListCompletion,
  setGridDefaultIdentityEditing,
  setResultsDefaultOutputMode,
  useApp,
  requestCloseSettings,
  WINDOW_SCOPE,
} from "../state/store";
import type { OutputMode } from "../editor/outputMode";
import { BUILTIN_THEMES, getBuiltinTheme } from "../theme/builtin";
import { currentVariant } from "../theme/engine";
import { resolveTheme } from "../theme/resolve";
import { TOKEN_KEYS } from "../theme/tokens";
import { toColorInput } from "../util/color";
import { Icon } from "./icons";
import { useEnterMotion, useOverlayClose } from "./overlay-motion";
import { trapTab, useRestoreFocus } from "../util/focus";

/**
 * Fix #59: turn raw input into a committed cap. Returns the rounded value
 * clamped to 1..5000, or `null` when the text carries no usable number
 * (empty / NaN) so the caller can revert to the stored value.
 */
export function sanitizeCapInput(raw: string): number | null {
  const n = Number(raw.trim());
  if (raw.trim() === "" || !Number.isFinite(n)) return null;
  return Math.min(5000, Math.max(1, Math.round(n)));
}

export default function SettingsPanel({ onClose }: { onClose: () => void }) {
  const state = useApp();
  const s = state.settings;
  const mode = selectActiveMode(state);
  // Store-driven exit phase: scrim click / Escape call requestCloseSettings,
  // which keeps the overlay mounted while its exit animation plays; onClose
  // fires when the animation ends (or after the fallback timeout).
  const { onAnimationEnd } = useOverlayClose(state.settingsClosing, onClose);
  const requestClose = requestCloseSettings;
  const partyEnter = useEnterMotion();

  const [schemeName, setSchemeName] = useState("");
  const [modeName, setModeName] = useState("");
  // Fix #35: two-step reset confirm (destructive: schemes + overrides go too).
  const [confirmReset, setConfirmReset] = useState(false);
  // Fix #60: two-step confirm per scheme delete (one armed row at a time).
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  // Fix #59: the history-cap number input keeps a local draft string so the
  // committed clamp (1..5000) never fights typing; sanitised on blur/Enter.
  const [capDraft, setCapDraft] = useState<string | null>(null);

  // Audit #81: focus the dialog on open — every other dialog autoFocuses
  // (Manager name, Palette input, Export first field). The close button is
  // the first interactive element, so it takes the initial focus.
  // Audit #82/#83: Tab stays inside the card; focus returns to the trigger.
  const closeRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    closeRef.current?.focus();
  }, []);
  useRestoreFocus();

  function commitCap(): void {
    if (capDraft === null) return;
    const clamped = sanitizeCapInput(capDraft);
    setCapDraft(null);
    if (clamped !== null && clamped !== s.historyCap) void setHistoryCap(clamped);
  }

  // Resolved theme for inherited-source badges.
  const base = getBuiltinTheme(s.theme.base);
  const resolved = resolveTheme(base, currentVariant(s.theme.variant), {
    window: s.theme.overrides[WINDOW_SCOPE],
  });
  const windowOverrides = s.theme.overrides[WINDOW_SCOPE] ?? {};

  return (
    <div
      className="nv-overlay nv-modal-overlay"
      data-closing={state.settingsClosing ? "" : undefined}
      onClick={requestClose}
      onKeyDown={(e) => trapTab(e, cardRef.current)}
      onAnimationEnd={onAnimationEnd}
    >
      <div
        ref={cardRef}
        className="nv-modal-card wide"
        data-enter={partyEnter ? "party" : undefined}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={t.settings.title}
      >
        <header className="nv-slide-head">
          <h2>{t.settings.title}</h2>
          <button ref={closeRef} className="nv-icon-btn" onClick={requestClose} aria-label={t.settings.close}>
            <Icon name="x" />
          </button>
        </header>

        <div className="nv-slide-body">
          <section>
            <h3>{t.theme.base}</h3>
            <div className="nv-theme-grid">
              {BUILTIN_THEMES.map((theme) => {
                // Cards preview the ACTIVE variant (light cards under Light,
                // dark cards under Dark) so the grid matches what clicking
                // does.
                const preview = theme[resolved.variant];
                return (
                  <button
                    key={theme.id}
                    className={
                      s.theme.base === theme.id ? "nv-theme-card selected" : "nv-theme-card"
                    }
                    // Audit #79: same selection semantics as the segmented
                    // controls (#66) — the selected card is aria-pressed.
                    aria-pressed={s.theme.base === theme.id}
                    onClick={() => {
                      // Commit clears the preview so the persisted theme wins.
                      previewThemeBase(null);
                      void setThemeBase(theme.id);
                    }}
                    // I-8: live preview — hover/focus show the theme on the
                    // whole UI (tokens apply instantly); leave/blur restores.
                    onMouseEnter={() => previewThemeBase(theme.id)}
                    onMouseLeave={() => previewThemeBase(null)}
                    onFocus={() => previewThemeBase(theme.id)}
                    onBlur={() => previewThemeBase(null)}
                    title={theme.character}
                  >
                    <span className="nv-theme-swatch" style={{ background: preview.bg }}>
                      <span className="nv-theme-dot" style={{ background: preview.accent }} />
                      <span className="nv-theme-dot" style={{ background: preview.accentHover }} />
                    </span>
                    <span>{theme.name}</span>
                  </button>
                );
              })}
            </div>

            <div className="nv-controls-row">
              <div className="nv-segmented" role="group" aria-label={t.theme.title}>
                <button
                  className={s.theme.variant === "dark" ? "selected" : ""}
                  aria-pressed={s.theme.variant === "dark"}
                  onClick={() => void setThemeVariant("dark")}
                >
                  <Icon name="moon" /> {t.theme.variantDark}
                </button>
                <button
                  className={s.theme.variant === "light" ? "selected" : ""}
                  aria-pressed={s.theme.variant === "light"}
                  onClick={() => void setThemeVariant("light")}
                >
                  <Icon name="sun" /> {t.theme.variantLight}
                </button>
                <button
                  className={s.theme.variant === "system" ? "selected" : ""}
                  aria-pressed={s.theme.variant === "system"}
                  onClick={() => void setThemeVariant("system")}
                >
                  <Icon name="monitor" /> {t.theme.variantSystem}
                </button>
              </div>

              <div className="nv-segmented" role="group" aria-label={t.theme.density}>
                <button
                  className={s.density === "compact" ? "selected" : ""}
                  aria-pressed={s.density === "compact"}
                  onClick={() => void setDensity("compact")}
                >
                  {t.theme.densityCompact}
                </button>
                <button
                  className={s.density === "comfortable" ? "selected" : ""}
                  aria-pressed={s.density === "comfortable"}
                  onClick={() => void setDensity("comfortable")}
                >
                  {t.theme.densityComfortable}
                </button>
              </div>

              <div className="nv-segmented" role="group" aria-label={t.theme.motion}>
                <button
                  className={s.motion === "off" ? "selected" : ""}
                  aria-pressed={s.motion === "off"}
                  onClick={() => void setMotion("off")}
                >
                  {t.theme.motionOff}
                </button>
                <button
                  className={s.motion === "normal" ? "selected" : ""}
                  aria-pressed={s.motion === "normal"}
                  onClick={() => void setMotion("normal")}
                >
                  {t.theme.motionNormal}
                </button>
                <button
                  className={s.motion === "extra" ? "selected" : ""}
                  aria-pressed={s.motion === "extra"}
                  onClick={() => void setMotion("extra")}
                >
                  {t.theme.motionExtra}
                </button>
                <button
                  className={s.motion === "party" ? "selected" : ""}
                  aria-pressed={s.motion === "party"}
                  onClick={() => void setMotion("party")}
                >
                  {t.theme.motionParty}
                </button>
              </div>
            </div>
          </section>

          {/* Startup: the welcome dialog is shown once per launch while this
              is on. Takes effect on the NEXT start (the current session
              already made its decision in loadAll). */}
          <section>
            <h3>{t.settings.startup}</h3>
            <label>
              <input
                type="checkbox"
                checked={s.welcomeEnabled}
                onChange={(e) => void setWelcomeEnabled(e.currentTarget.checked)}
              />{" "}
              {t.settings.welcomeEnabled}
            </label>
            <p className="nv-hint">{t.settings.welcomeEnabledHint}</p>
          </section>

          {/* Interaction: wheel over an overflowing tab strip scrolls it
              horizontally; the invert toggle flips the direction. */}
          <section>
            <h3>{t.settings.tabs}</h3>
            <label>
              <input
                type="checkbox"
                checked={s.wheelScrollTabs}
                onChange={(e) => void setWheelScrollTabs(e.currentTarget.checked)}
              />{" "}
              {t.settings.wheelScrollTabs}
            </label>
            <p className="nv-hint">{t.settings.wheelScrollTabsHint}</p>
            <label>
              <input
                type="checkbox"
                checked={s.wheelScrollInvert}
                disabled={!s.wheelScrollTabs}
                onChange={(e) => void setWheelScrollInvert(e.currentTarget.checked)}
              />{" "}
              {t.settings.wheelScrollInvert}
            </label>
            <p className="nv-hint">{t.settings.wheelScrollInvertHint}</p>
          </section>

          {/* R1.8: SSMS Tools > Options parity — editor, grid and results
              defaults. Each persists immediately; the query editor re-applies
              the two editor options live (no restart). */}
          <section>
            <h3>{t.settings.editor}</h3>
            <label>
              <input
                type="checkbox"
                checked={s.editor.wordWrap}
                onChange={(e) => void setWordWrap(e.currentTarget.checked)}
              />{" "}
              {t.settings.wordWrap}
            </label>
            <p className="nv-hint">{t.settings.wordWrapHint}</p>
            <label>
              <input
                type="checkbox"
                checked={s.editor.autoListCompletion}
                onChange={(e) => void setAutoListCompletion(e.currentTarget.checked)}
              />{" "}
              {t.settings.autoListCompletion}
            </label>
            <p className="nv-hint">{t.settings.autoListCompletionHint}</p>
          </section>

          <section>
            <h3>{t.settings.grid}</h3>
            <label>
              <input
                type="checkbox"
                checked={s.grid.defaultIdentityEditing}
                onChange={(e) => void setGridDefaultIdentityEditing(e.currentTarget.checked)}
              />{" "}
              {t.settings.defaultIdentityEditing}
            </label>
            <p className="nv-hint">{t.settings.defaultIdentityEditingHint}</p>
          </section>

          <section>
            <h3>{t.settings.results}</h3>
            <label className="nv-field">
              <span>{t.settings.defaultOutputMode}</span>
              <select
                value={s.results.defaultOutputMode}
                onChange={(e) =>
                  void setResultsDefaultOutputMode(e.currentTarget.value as OutputMode)
                }
              >
                <option value="grid">{t.editor.outputGrid}</option>
                <option value="text">{t.editor.outputText}</option>
                <option value="file">{t.editor.outputFile}</option>
              </select>
            </label>
            <p className="nv-hint">{t.settings.defaultOutputModeHint}</p>
          </section>

          {/* M2: schema browser preference. Persisted only — open trees
              apply it on the user's next refresh (hint below). */}
          <section>
            <h3>{t.settings.schema}</h3>
            <label>
              <input
                type="checkbox"
                checked={s.showSystemObjects}
                onChange={(e) => void setShowSystemObjects(e.currentTarget.checked)}
              />{" "}
              {t.settings.showSystemObjects}
            </label>
            <p className="nv-hint">{t.settings.showSystemObjectsHint}</p>
          </section>

          {/* M8 Stage B: query-history privacy + keep count. Both mirror into
              the flat backend keys the recorder/pruner read. */}
          <section>
            <h3>{t.settings.history}</h3>
            <label>
              <input
                type="checkbox"
                checked={s.historyEnabled}
                onChange={(e) => void setHistoryEnabled(e.currentTarget.checked)}
              />{" "}
              {t.settings.historyEnabled}
            </label>
            <p className="nv-hint">{t.settings.historyEnabledHint}</p>
            <label className="nv-field">
              <span>{t.settings.historyCap}</span>
              <input
                type="number"
                min={1}
                max={5000}
                disabled={!s.historyEnabled}
                value={capDraft ?? String(s.historyCap)}
                onChange={(e) => setCapDraft(e.currentTarget.value)}
                onBlur={commitCap}
                onKeyDown={(e) => {
                  if (e.key === "Enter") commitCap();
                }}
              />
            </label>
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
                    className={
                      "nv-btn danger sm" +
                      (confirmDeleteId === scheme.id ? " armed" : "")
                    }
                    onClick={() => {
                      if (confirmDeleteId !== scheme.id) {
                        setConfirmDeleteId(scheme.id);
                        return;
                      }
                      setConfirmDeleteId(null);
                      void deleteScheme(scheme.id);
                    }}
                    aria-label={
                      confirmDeleteId === scheme.id
                        ? t.theme.deleteSchemeConfirm
                        : t.theme.deleteScheme
                    }
                    title={
                      confirmDeleteId === scheme.id
                        ? t.theme.deleteSchemeConfirm
                        : t.theme.deleteScheme
                    }
                  >
                    <Icon name="trash" size={12} />
                  </button>
                </li>
              ))}
            </ul>
            {/* Audit #137: a real form — Enter in the name input submits, the
                button is a plain submit. The old button-only flow made Enter
                a dead key. */}
            <form
              className="nv-inline-form"
              onSubmit={(e) => {
                e.preventDefault();
                const name = schemeName.trim();
                if (name === "") return;
                void saveScheme(name);
                setSchemeName("");
              }}
            >
              <input
                value={schemeName}
                onChange={(e) => setSchemeName(e.currentTarget.value)}
                placeholder={t.theme.schemeName}
              />
              <button className="nv-btn" type="submit" disabled={schemeName.trim() === ""}>
                {t.theme.saveScheme}
              </button>
            </form>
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
                className="nv-btn"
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
          <button
            className="nv-btn danger"
            onClick={() => {
              if (!confirmReset) {
                setConfirmReset(true);
                return;
              }
              setConfirmReset(false);
              void resetSettings();
            }}
          >
            {confirmReset ? t.settings.resetConfirm : t.settings.reset}
          </button>
          <button className="nv-btn primary" onClick={requestClose}>
            {t.settings.close}
          </button>
        </footer>
      </div>
    </div>
  );
}
