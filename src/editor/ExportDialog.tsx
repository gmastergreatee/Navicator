/**
 * CSV export options dialog (M7 Stage C). Opens from the result tab's export
 * button; confirming returns a complete [`CsvOptions`] (never partial — the
 * backend receives every field). Options survive across openings within the
 * session (module-level memory, Navicat behavior) but never persist to disk.
 * Escape or scrim click cancels without exporting.
 */

import { useEffect, useRef, useState } from "react";
import type { CsvOptions } from "../api";
import { defaultCsvOptions } from "../api";
import { en as t } from "../i18n/en";
import { useEnterMotion } from "../components/overlay-motion";

/** Last-used options (session memory). Defaults on first use. */
let lastOptions: CsvOptions = defaultCsvOptions();

/** Test-only escape hatch: restore RFC 4180 defaults between tests. */
export function __resetLastOptions(): void {
  lastOptions = defaultCsvOptions();
}

interface ExportDialogProps {
  onCancel: () => void;
  onSubmit: (opts: CsvOptions) => void;
}

export default function ExportDialog({ onCancel, onSubmit }: ExportDialogProps) {
  const [opts, setOpts] = useState<CsvOptions>({ ...lastOptions });
  const partyEnter = useEnterMotion();
  const firstField = useRef<HTMLInputElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    firstField.current?.focus();
  }, []);

  /** Focusable controls inside the dialog card, in DOM order. */
  const focusables = (): HTMLElement[] => {
    const card = cardRef.current;
    if (card === null) return [];
    return Array.from(
      card.querySelectorAll<HTMLElement>(
        "input, select, textarea, button, [href], [tabindex]:not([tabindex='-1'])",
      ),
    ).filter((el) => !el.hasAttribute("disabled"));
  };

  const set = <K extends keyof CsvOptions>(key: K, value: CsvOptions[K]): void =>
    setOpts((prev) => ({ ...prev, [key]: value }));

  const confirm = (): void => {
    lastOptions = { ...opts };
    onSubmit({ ...opts });
  };

  return (
    <div
      className="nv-overlay export-overlay"
      onClick={onCancel}
      role="dialog"
      aria-modal="true"
      aria-label={t.editor.exportDialogTitle}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          onCancel();
          return;
        }
        // Fix #28: Tab focus stays inside the dialog — Tab on the last control
        // wraps to the first, Shift+Tab on the first wraps to the last, and a
        // focus that escaped the card is pulled back in.
        if (e.key !== "Tab") return;
        const card = cardRef.current;
        if (card === null) return;
        const items = focusables();
        if (items.length === 0) return;
        const active = document.activeElement;
        const inside = active !== null && card.contains(active);
        if (!inside) {
          e.preventDefault();
          (e.shiftKey ? items[items.length - 1] : items[0]).focus();
        } else if (e.shiftKey && active === items[0]) {
          e.preventDefault();
          items[items.length - 1].focus();
        } else if (!e.shiftKey && active === items[items.length - 1]) {
          e.preventDefault();
          items[0].focus();
        }
      }}
    >
      <div
        ref={cardRef}
        className="nv-modal-card export-dialog-card"
        data-enter={partyEnter ? "party" : undefined}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="export-dialog-title">{t.editor.exportDialogTitle}</h2>

        <fieldset className="nv-fieldset">
          <legend>{t.editor.exportFormatGroup}</legend>
          <div className="nv-field">
            <span>{t.editor.exportDelimiter}</span>
            <div className="nv-inline-form">
              <input
                ref={firstField}
                type="text"
                value={opts.delimiter}
                maxLength={1}
                aria-label={t.editor.exportDelimiter}
                onChange={(e) => set("delimiter", e.target.value)}
              />
              {([",", ";", "\t"] as const).map((ch) => (
                <button
                  key={ch}
                  type="button"
                  className="nv-btn"
                  onClick={() => set("delimiter", ch)}
                >
                  {ch === "\t" ? "TAB" : ch}
                </button>
              ))}
            </div>
          </div>
          <div className="nv-field">
            <span>{t.editor.exportQuote}</span>
            <input
              type="text"
              value={opts.quote}
              maxLength={1}
              onChange={(e) => set("quote", e.target.value)}
            />
          </div>
        </fieldset>

        <fieldset className="nv-fieldset">
          <legend>{t.editor.exportContentGroup}</legend>
          <label>
            <input
              type="checkbox"
              checked={opts.header}
              onChange={(e) => set("header", e.target.checked)}
            />
            {t.editor.exportHeaderRow}
          </label>
          <div className="nv-field">
            <span>{t.editor.exportNullRepr}</span>
            <input
              type="text"
              value={opts.null_repr}
              onChange={(e) => set("null_repr", e.target.value)}
            />
          </div>
        </fieldset>

        <fieldset className="nv-fieldset">
          <legend>{t.editor.exportAdvancedGroup}</legend>
          <div className="nv-field">
            <span>{t.editor.exportEncoding}</span>
            <select
              value={opts.encoding}
              onChange={(e) => set("encoding", e.target.value as CsvOptions["encoding"])}
            >
              <option value="utf8">UTF-8</option>
              <option value="win1252">Windows-1252</option>
            </select>
          </div>
          <div className="nv-field">
            <span>{t.editor.exportLineEnding}</span>
            <select
              value={opts.line_ending}
              onChange={(e) => set("line_ending", e.target.value as CsvOptions["line_ending"])}
            >
              <option value="crlf">CRLF</option>
              <option value="lf">LF</option>
            </select>
          </div>
          <div className="nv-field">
            <span>{t.editor.exportDateFormat}</span>
            <select
              value={opts.date_format}
              onChange={(e) => set("date_format", e.target.value as CsvOptions["date_format"])}
            >
              <option value="iso">ISO 8601</option>
              <option value="dmy_slash">DD/MM/YYYY</option>
              <option value="dmy_dash">DD-MM-YYYY</option>
            </select>
          </div>
        </fieldset>

        <footer className="nv-slide-foot">
          <button type="button" className="nv-btn" onClick={onCancel}>
            {t.editor.exportCancel}
          </button>
          <button type="button" className="nv-btn primary" onClick={confirm}>
            {t.editor.exportConfirm}
          </button>
        </footer>
      </div>
    </div>
  );
}
