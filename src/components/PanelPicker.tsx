/**
 * Panel picker (Window > Open panel… / File > Open panel…): the recovery
 * surface for an empty workspace. Every built-in panel type is listed;
 * picking one re-creates it on screen (dockActivateType ensures the built-in
 * panel exists, then activates it) and closes the picker — the user can then
 * drag tabs to build a custom layout from scratch. Same minimal-modal shape
 * as AboutDialog: scrim click / Close dismiss, no exit phase.
 * Audit #82/#83: Tab trapped inside the card, focus restored on close.
 */

import { useRef } from "react";
import { en as t } from "../i18n/en";
import { dockActivateType } from "../dock/dockStore";
import { PANEL_ID, typeTitle } from "../dock/layout";
import { Icon } from "./icons";
import { useEnterMotion } from "./overlay-motion";
import { trapTab, useRestoreFocus } from "../util/focus";

export default function PanelPicker({ onClose }: { onClose: () => void }) {
  const partyEnter = useEnterMotion();
  const cardRef = useRef<HTMLDivElement>(null);
  useRestoreFocus();

  // One entry per built-in panel type. dockActivateType is idempotent:
  // already-open panels are merely activated, closed ones re-created.
  const entries = Object.entries(PANEL_ID);

  return (
    <div
      className="nv-overlay panel-picker-overlay"
      onClick={onClose}
      onKeyDown={(e) => trapTab(e, cardRef.current)}
      role="dialog"
      aria-modal="true"
      aria-label={t.dock.pickerTitle}
    >
      <div
        ref={cardRef}
        className="nv-panel-picker-card"
        data-enter={partyEnter ? "party" : undefined}
        onClick={(e) => e.stopPropagation()}
      >
        <h2>{t.dock.pickerTitle}</h2>
        <p className="nv-muted">{t.dock.pickerHint}</p>
        <div className="nv-panel-picker-list">
          {entries.map(([type]) => (
            <button
              key={type}
              type="button"
              className="nv-panel-picker-item"
              onClick={() => {
                dockActivateType(type);
                onClose();
              }}
            >
              <Icon name="layers" />
              {typeTitle(type)}
            </button>
          ))}
        </div>
        <footer className="nv-slide-foot">
          <button type="button" className="nv-btn" onClick={onClose}>
            {t.dock.pickerClose}
          </button>
        </footer>
      </div>
    </div>
  );
}
