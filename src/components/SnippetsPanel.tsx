// @vitest-environment jsdom
/**
 * Snippets library panel (M8 Stage B).
 *
 * Personal snippet CRUD over the backend's snippets table:
 * - list with title/tags/SQL preview; clicking a row loads it into the form
 *   (edit mode — saving updates that row, `created_at` preserved server-side);
 * - save form: title (required), SQL, comma-separated tags;
 * - insert-at-cursor into the live Monaco editor via the active-editor
 *   registry (no editor mounted → button disabled);
 * - JSON export/import through the backend path commands (same pattern as
 *   CSV import: dialog picks the path, Rust reads/writes the file);
 * - delete with per-row button (idempotent backend).
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { en as t } from "../i18n/en";
import { pluralCount } from "../i18n/plural";
import { snippetDelete, snippetSave, snippetsExport, snippetsImport, snippetsList } from "../api";
import type { Snippet } from "../api";
import { useActiveEditor } from "../editor/activeEditor";

function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}

export default function SnippetsPanel() {
  const [rows, setRows] = useState<Snippet[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [editId, setEditId] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [sql, setSql] = useState("");
  const [tags, setTags] = useState("");
  // GUI fix #21: client-side search over title/tags/SQL (the whole library is
  // already loaded; filtering is instant and never re-hits the backend).
  const [search, setSearch] = useState("");
  // GUI fix #26: two-step delete — the first click arms the row, the second
  // deletes it (same pattern as the history panel's clear confirm).
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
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
        setRows(list);
        setError(null);
      }
    } catch (e) {
      if (mounted.current) setError(errText(e));
    }
  }, []);

  useEffect(() => {
    // Audit #163: async IPC load — every setState runs in an await
    // continuation (guarded by mounted.current); a legitimate mount-time
    // sync with the external store. The rule flags the call conservatively.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
  }, [refresh]);

  const resetForm = useCallback(() => {
    setEditId(null);
    setTitle("");
    setSql("");
    setTags("");
  }, []);

  const onSave = useCallback(async () => {
    const trimmed = title.trim();
    if (trimmed === "") {
      if (mounted.current) setError(t.snippets.noTitle);
      return;
    }
    const tagList = tags
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    try {
      const stored = await snippetSave({ id: editId, title: trimmed, sql, tags: tagList });
      if (!mounted.current) return;
      setRows((r) => {
        const others = r.filter((s) => s.id !== stored.id);
        return [...others, stored].sort((a, b) => a.created_at - b.created_at);
      });
      resetForm();
      setStatus(t.snippets.saved);
    } catch (e) {
      if (mounted.current) setError(errText(e));
    }
  }, [editId, title, sql, tags, resetForm]);

  const onDelete = useCallback(async (id: string) => {
    try {
      await snippetDelete(id);
      if (!mounted.current) return;
      setRows((r) => r.filter((s) => s.id !== id));
      setEditId((cur) => (cur === id ? null : cur));
      setConfirmDeleteId((cur) => (cur === id ? null : cur));
    } catch (e) {
      if (mounted.current) setError(errText(e));
    }
  }, []);

  /** Fix #26: arm → confirm. First click selects the row for deletion, the
   *  second (same row) performs it. Any other interaction disarms. */
  const onDeleteClick = useCallback(
    (id: string) => {
      if (confirmDeleteId === id) void onDelete(id);
      else setConfirmDeleteId(id);
    },
    [confirmDeleteId, onDelete],
  );

  // Fix #21: case-insensitive substring match over title, tags and SQL.
  const needle = search.trim().toLowerCase();
  const visible =
    needle === ""
      ? rows
      : rows.filter(
          (s) =>
            s.title.toLowerCase().includes(needle) ||
            s.sql.toLowerCase().includes(needle) ||
            s.tags.some((tag) => tag.toLowerCase().includes(needle)),
        );

  /** Insert the FORM's SQL at the live editor's cursor (reactive: the button
   *  enables/disables as tabs mount and unmount). */
  const active = useActiveEditor();
  const onInsert = useCallback(() => {
    if (!active) return;
    const pos = active.instance.getPosition();
    const line = pos?.lineNumber ?? 1;
    const col = pos?.column ?? 1;
    active.instance.executeEdits("snippets-insert", [
      {
        range: { startLineNumber: line, startColumn: col, endLineNumber: line, endColumn: col },
        text: sql,
      },
    ]);
  }, [active, sql]);

  const onExport = useCallback(async () => {
    setStatus(null);
    let path: string | null;
    try {
      path = await save({ defaultPath: "snippets.json" });
    } catch (e) {
      if (mounted.current) setError(errText(e));
      return;
    }
    if (path === null) return;
    try {
      // Fix #9: surface the backend's exported count instead of a bare "Saved."
      // Audit #65: wording through the catalog.
      const n = await snippetsExport(path);
      if (mounted.current) setStatus(t.snippets.exported(pluralCount(n, "snippet")));
    } catch (e) {
      if (mounted.current) setError(errText(e));
    }
  }, []);

  const onImport = useCallback(async () => {
    setStatus(null);
    let path: string | null;
    try {
      path = await open({
        multiple: false,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
    } catch (e) {
      if (mounted.current) setError(errText(e));
      return;
    }
    if (typeof path !== "string") return;
    try {
      // Fix #9: report the imported count; import creates fresh rows, so the
      // user must see how many landed. Audit #65: wording through the catalog.
      const n = await snippetsImport(path);
      if (mounted.current) {
        await refresh();
        setStatus(t.snippets.imported(pluralCount(n, "snippet")));
      }
    } catch (e) {
      if (mounted.current) setError(errText(e));
    }
  }, [refresh]);

  return (
    <div className="nv-snippets">
      {/* Fix #21: search box above the list — filters the loaded library. */}
      <input
        type="search"
        className="nv-snippet-search"
        aria-label={t.snippets.search}
        placeholder={t.snippets.search}
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      <ul className="nv-snippet-list">
        {visible.map((s) => (
          <li
            key={s.id}
            className={s.id === editId ? "nv-snippet-row selected" : "nv-snippet-row"}
          >
            <button
              type="button"
              className="nv-snippet-main"
              title={s.sql}
              onClick={() => {
                setEditId(s.id);
                setTitle(s.title);
                setSql(s.sql);
                setTags(s.tags.join(", "));
                setStatus(null);
              }}
            >
              <span className="nv-snippet-title">{s.title}</span>
              {s.tags.length > 0 && <span className="nv-badge">{s.tags.join(", ")}</span>}
            </button>
            <button
              type="button"
              className={confirmDeleteId === s.id ? "nv-icon-btn danger armed" : "nv-icon-btn"}
              title={confirmDeleteId === s.id ? t.snippets.confirmDelete : t.snippets.delete}
              // Audit #115: the accessible name must follow the armed state —
              // screen-reader users need "Delete?" announced on the armed row.
              aria-label={
                confirmDeleteId === s.id ? t.snippets.confirmDelete : t.snippets.delete
              }
              onClick={() => onDeleteClick(s.id)}
            >
              ✕
            </button>
          </li>
        ))}
        {visible.length === 0 && (
          <li className="nv-muted nv-snippet-empty">
            {rows.length === 0 ? t.snippets.empty : t.snippets.noMatches}
          </li>
        )}
      </ul>

      <div className="nv-snippet-toolbar">
        <button type="button" className="nv-btn sm" onClick={resetForm}>
          {t.snippets.new}
        </button>
        <button type="button" className="nv-btn sm" onClick={() => void onExport()} disabled={rows.length === 0}>
          {t.snippets.export}
        </button>
        <button type="button" className="nv-btn sm" onClick={() => void onImport()}>
          {t.snippets.import}
        </button>
      </div>

      <form
        className="nv-snippet-form"
        onSubmit={(e) => {
          e.preventDefault();
          void onSave();
        }}
      >
        <input
          aria-label={t.snippets.titlePlaceholder}
          placeholder={t.snippets.titlePlaceholder}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        <textarea
          aria-label={t.snippets.sqlPlaceholder}
          placeholder={t.snippets.sqlPlaceholder}
          value={sql}
          onChange={(e) => setSql(e.target.value)}
          rows={4}
        />
        <input
          aria-label={t.snippets.tagsPlaceholder}
          placeholder={t.snippets.tagsPlaceholder}
          value={tags}
          onChange={(e) => setTags(e.target.value)}
        />
        <div className="nv-snippet-form-actions">
          <button type="submit" className="nv-btn primary sm" disabled={title.trim() === ""}>
            {editId === null ? t.snippets.save : t.snippets.update}
          </button>
          <button type="button" className="nv-btn sm" onClick={onInsert} disabled={!active || sql.trim() === ""}>
            {t.snippets.insert}
          </button>
        </div>
      </form>

      {error !== null && <p className="nv-form-error">{error}</p>}
      {status !== null && <p className="nv-hint">{status}</p>}
    </div>
  );
}
