/**
 * Empty workspace state. The connection list lives in the sidebar in every
 * mode, so the workspace only offers affordances: new connection, palette,
 * settings. Advanced mode additionally shows a power-user cheat sheet.
 */

import { en as t } from "../i18n/en";
import { openManager, openPalette, openSettings, selectActiveMode, useApp } from "../state/store";
import { modShortcut, withShortcut } from "../util/platform";
import { useEnterMotion } from "./overlay-motion";
import { Icon } from "./icons";

export default function Welcome() {
  const state = useApp();
  const mode = selectActiveMode(state);
  const partyEnter = useEnterMotion();
  return (
    <div className="nv-welcome" data-enter={partyEnter ? "party" : undefined}>
      <div className="nv-welcome-brand">
        <Icon name="compass" size={48} />
        <h1>{t.app.name}</h1>
        <p>{t.app.tagline}</p>
      </div>

      {!state.loaded && <p className="nv-muted">{t.errors.loadFailed}</p>}

      <div className="nv-welcome-actions">
        <button className="nv-btn primary" onClick={() => openManager(null)}>
          <Icon name="plus" /> {t.connections.add}
        </button>
        <button className="nv-btn" onClick={openPalette}>
          {modShortcut}
        </button>
        <button className="nv-btn" onClick={openSettings}>
          <Icon name="settings" /> {t.settings.title}
        </button>
      </div>

      {state.connections.length > 0 && (
        <p className="nv-muted nv-hint">
          {state.connections.length} {withShortcut(t.connections.countHint)}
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
  );
}