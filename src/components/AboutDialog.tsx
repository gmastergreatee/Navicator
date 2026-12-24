/**
 * About dialog (Help menu): version, license, tagline. Minimal modal —
 * scrim click or Close dismisses it. No exit phase in M1; the three main
 * overlays carry the two-phase close machinery (components/overlay-motion).
 */

import { en as t } from "../i18n/en";
import { APP_VERSION } from "../util/version";
import { Icon } from "./icons";
import { useEnterMotion } from "./overlay-motion";

export default function AboutDialog({ onClose }: { onClose: () => void }) {
  const partyEnter = useEnterMotion();

  return (
    <div
      className="nv-overlay about-overlay"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={t.about.title}
    >
      <div
        className="nv-about-card"
        data-enter={partyEnter ? "party" : undefined}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="nv-about-brand">
          <Icon name="compass" size={28} />
          <h2>{t.app.name}</h2>
        </div>
        <p className="nv-muted">{t.app.tagline}</p>
        <p>
          Version {APP_VERSION} · {t.about.license}
        </p>
        <footer className="nv-slide-foot">
          <button className="nv-btn primary" onClick={onClose}>
            {t.about.close}
          </button>
        </footer>
      </div>
    </div>
  );
}
