/**
 * Empty workspace state. In Minimal mode this is the only navigation
 * surface besides the palette, so it doubles as the mode's affordance hub.
 */

import { en as t } from "../i18n/en";
import { openManager, openPalette, openSettings, useApp } from "../state/store";
import { modShortcut, withShortcut } from "../util/platform";
import { Icon } from "./icons";

export default function Welcome() {
  const state = useApp();
  return (
    <div className="nv-welcome">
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
    </div>
  );
}