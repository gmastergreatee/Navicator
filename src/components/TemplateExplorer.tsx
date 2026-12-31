// @vitest-environment jsdom
/**
 * Template Explorer panel (roadmap R1.3).
 *
 * SSMS-style browsable template tree over the EXISTING snippets store:
 * categories (built-in catalog order, then "My Templates") → template list →
 * click/Enter inserts the template SQL at the live editor's caret through the
 * active-editor registry. Built-ins are seeded at app startup (idempotent
 * upserts); user-created templates are saved with the `template` tag and a
 * category tag, so they land in this same tree.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { en as t } from "../i18n/en";
import { snippetDelete, snippetSave, snippetsList } from "../api";
import type { Snippet } from "../api";
import { useActiveEditor } from "../editor/activeEditor";
import {
  BUILT_IN_CATEGORIES,
  MY_TEMPLATES,
  TEMPLATE_TAG,
  categoryOf,
  groupByCategory,
  isTemplate,
} from "./templates";

function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}

export default function TemplateExplorer() {
  const [rows, setRows] = useState<Snippet[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  // Collapsed categories — everything starts expanded (SSMS shows the tree
  // collapsed, but our catalog is small enough to scan).
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  // New-template form state.
  const [newTitle, setNewTitle] = useState("");
  const [newCategory, setNewCategory] = useState(MY_TEMPLATES);
  const [newSql, setNewSql] = useState("");
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const list = await snippetsList();
      if (mounted.current) {
        setRows(list.filter(isTemplate));
        setError(null);
      }
    } catch (e) {
      if (mounted.current) setError(errText(e));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const groups = groupByCategory(rows);

  const toggleCategory = useCallback((category: string) => {
    setCollapsed((cur) => {
      const next = new Set(cur);
      if (next.has(category)) next.delete(category);
      else next.add(category);
      return next;
    });
  }, []);

  /** Insert a template's SQL at the live editor's caret (reactive enable via
   *  the active-editor registry — same path as the snippets panel). */
  const active = useActiveEditor();
  const insert = useCallback(
    (sql: string) => {
      if (!active) return;
      const pos = active.instance.getPosition();
      const line = pos?.lineNumber ?? 1;
      const col = pos?.column ?? 1;
      active.instance.executeEdits("template-insert", [
        {
          range: { startLineNumber: line, startColumn: col, endLineNumber: line, endColumn: col },
          text: sql,
        },
      ]);
    },
    [active],
  );

  const onDelete = useCallback(
    async (id: string) => {
      try {
        await snippetDelete(id);
        if (!mounted.current) return;
        setRows((r) => r.filter((s) => s.id !== id));
      } catch (e) {
        if (mounted.current) setError(errText(e));
      }
    },
    [],
  );

  const onCreate = useCallback(async () => {
    const title = newTitle.trim();
    if (title === "" || newSql.trim() === "") {
      if (mounted.current) setError(t.templates.needTitleAndSql);
      return;
    }
    try {
      const stored = await snippetSave({
        id: null,
        title,
        sql: newSql,
        tags: [TEMPLATE_TAG, `cat:${newCategory}`],
      });
      if (!mounted.current) return;
      setRows((r) => [...r, stored]);
      setNewTitle("");
      setNewSql("");
      setStatus(t.templates.saved);
    } catch (e) {
      if (mounted.current) setError(errText(e));
    }
  }, [newTitle, newCategory, newSql]);

  return (
    <div className="nv-templates">
      {groups.map((g) => (
        <div key={g.category} className="nv-template-group">
          <button
            type="button"
            className="nv-template-cat"
            aria-expanded={!collapsed.has(g.category)}
            onClick={() => toggleCategory(g.category)}
          >
            <span className="nv-template-caret">{collapsed.has(g.category) ? "▸" : "▾"}</span>
            {g.category}
            <span className="nv-badge">{g.items.length}</span>
          </button>
          {!collapsed.has(g.category) && (
            <ul className="nv-snippet-list">
              {g.items.map((s) => (
                <li key={s.id} className="nv-snippet-row">
                  <button
                    type="button"
                    className="nv-snippet-main"
                    title={s.sql}
                    disabled={!active}
                    onClick={() => insert(s.sql)}
                    onDoubleClick={() => insert(s.sql)}
                  >
                    <span className="nv-snippet-title">{s.title}</span>
                    <span className="nv-badge">{categoryOf(s) === MY_TEMPLATES ? "mine" : "built-in"}</span>
                  </button>
                  <button
                    type="button"
                    className="nv-icon-btn"
                    title={t.templates.delete}
                    aria-label={t.templates.delete}
                    onClick={() => void onDelete(s.id)}
                  >
                    ✕
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
      {groups.length === 0 && <p className="nv-muted nv-snippet-empty">{t.templates.empty}</p>}

      <form
        className="nv-snippet-form"
        onSubmit={(e) => {
          e.preventDefault();
          void onCreate();
        }}
      >
        <input
          aria-label={t.templates.titlePlaceholder}
          placeholder={t.templates.titlePlaceholder}
          value={newTitle}
          onChange={(e) => setNewTitle(e.target.value)}
        />
        <select
          aria-label={t.templates.categoryLabel}
          value={newCategory}
          onChange={(e) => setNewCategory(e.target.value)}
        >
          {[...BUILT_IN_CATEGORIES, MY_TEMPLATES].map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        <textarea
          aria-label={t.templates.sqlPlaceholder}
          placeholder={t.templates.sqlPlaceholder}
          value={newSql}
          onChange={(e) => setNewSql(e.target.value)}
          rows={4}
        />
        <div className="nv-snippet-form-actions">
          <button
            type="submit"
            className="nv-btn primary sm"
            disabled={newTitle.trim() === "" || newSql.trim() === ""}
          >
            {t.templates.save}
          </button>
        </div>
      </form>

      {error !== null && <p className="nv-form-error">{error}</p>}
      {status !== null && <p className="nv-hint">{status}</p>}
    </div>
  );
}