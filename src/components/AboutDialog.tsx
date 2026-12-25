/**
 * About dialog (Help menu): version, license, tagline. Minimal modal —
 * scrim click or Close dismisses it. No exit phase in M1; the three main
 * overlays carry the two-phase close machinery (components/overlay-motion).
 * Audit #82/#83: Tab is trapped inside the card and focus returns to the
 * trigger on close (util/focus).
 */

import { useRef } from "react";
import { en as t } from "../i18n/en";
import { APP_VERSION } from "../util/version";
import { Icon } from "./icons";
import { useEnterMotion } from "./overlay-motion";
import { trapTab, useRestoreFocus } from "../util/focus";

export default function AboutDialog({ onClose }: { onClose: () => void }) {
  const partyEnter = useEnterMotion();
  const cardRef = useRef<HTMLDivElement>(null);
  useRestoreFocus();

  return (
    <div
      className="nv-overlay about-overlay"
      onClick={onClose}
      onKeyDown={(e) => trapTab(e, cardRef.current)}
      role="dialog"
      aria-modal="true"
      aria-label={t.about.title}
    >
      <div
        ref={cardRef}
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