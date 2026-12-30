/**
 * Welcome dialog — shown once per startup/reload while the persisted
 * `settings.welcomeEnabled` is on (set by loadAll; never reopens until the
 * next launch). Carries its own close button plus an opt-out checkbox that
 * shares the persisted key with the Settings panel. The connection list
 * lives in the sidebar in every mode, so the dialog only offers
 * affordances: new connection, palette, settings. Advanced mode additionally
 * shows a power-user cheat sheet.
 */

import { useRef } from "react";
import { en as t } from "../i18n/en";
import { pluralCount } from "../i18n/plural";
import {
  openManager,
  openPalette,
  openSettings,
  requestCloseWelcome,
  selectActiveMode,
  setWelcomeEnabled,
  useApp,
} from "../state/store";
import { modShortcut } from "../util/platform";
import { useEnterMotion, useOverlayClose } from "./overlay-motion";
import { Icon } from "./icons";
import { trapTab, useRestoreFocus } from "../util/focus";

export default function WelcomeDialog({ onClose }: { onClose: () => void }) {
  const state = useApp();
  const mode = selectActiveMode(state);
  // Store-driven exit phase (same machinery as the main overlays): the X /
  // scrim / checkbox opt-out call requestCloseWelcome, which keeps the
  // dialog mounted while its exit animation plays; onClose fires when the
  // animation ends. Motion "off" zeroes every duration, so the exit is an
  // instant pop there by design.
  const { onAnimationEnd } = useOverlayClose(state.welcomeClosing, onClose);
  const requestClose = requestCloseWelcome;
  const partyEnter = useEnterMotion();
  const cardRef = useRef<HTMLDivElement>(null);
  useRestoreFocus();

  return (
    <div
      className="nv-overlay nv-modal-overlay"
      data-closing={state.welcomeClosing ? "" : undefined}
      onClick={requestClose}
      onAnimationEnd={onAnimationEnd}
      onKeyDown={(e) => trapTab(e, cardRef.current)}
      role="dialog"
      aria-modal="true"
      aria-label={t.welcome.dialogTitle}
    >
      <div
        ref={cardRef}
        className="nv-modal-card welcome-card"
        data-enter={partyEnter ? "party" : undefined}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="nv-slide-head">
          <h2>{t.welcome.dialogTitle}</h2>
          <button className="nv-icon-btn" onClick={requestClose} aria-label={t.settings.close}>
            <Icon name="x" />
          </button>
        </header>

        <div className="nv-welcome" data-enter={partyEnter ? "party" : undefined}>
          <div className="nv-welcome-brand">
            <Icon name="compass" size={48} />
            <h1>{t.app.name}</h1>
            <p>{t.app.tagline}</p>
          </div>

          <div className="nv-welcome-actions">
            <button className="nv-btn primary" onClick={() => openManager(null)}>
              <Icon name="plus" /> {t.connections.add}
            </button>
            <button
              className="nv-btn"
              onClick={openPalette}
              aria-keyshortcuts={modShortcut}
            >
              {/* Audit #128: a real label, not just the raw shortcut text. */}
              {t.welcome.paletteOpen} ({modShortcut})
            </button>
            <button className="nv-btn" onClick={openSettings}>
              <Icon name="settings" /> {t.settings.title}
            </button>
          </div>

          {state.connections.length > 0 && (
            <p className="nv-muted nv-hint">
              {/* Audit #129: catalog-driven; Fix #2 pluralization kept. */}
              {t.welcome.hint
                .replace("{saved}", pluralCount(state.connections.length, "saved connection"))
                .replace("{key}", modShortcut)}
            </p>
          )}

          {mode.layout.welcomeTips && (
            <aside className="nv-welcome-tips">
              <h2>{t.welcome.tipsTitle}</h2>
              <ul>
                <li>{t.welcome.tipPalette}</li>
                <li>{t.welcome.tipSidebar}</li>
                <li>{t.welcome.tipModes}</li>
                <li>{t.welcome.tipTheme}</li>
              </ul>
            </aside>
          )}
        </div>

        <footer className="nv-welcome-foot">
          <label>
            <input
              type="checkbox"
              checked={state.settings.welcomeEnabled}
              onChange={(e) => {
                void setWelcomeEnabled(e.currentTarget.checked);
                // Unchecking is an explicit "never again this session" —
                // start the exit; re-checking just re-arms next startup.
                if (!e.currentTarget.checked) requestClose();
              }}
            />{" "}
            {t.settings.welcomeEnabled}
          </label>
        </footer>
      </div>
    </div>
  );
}
