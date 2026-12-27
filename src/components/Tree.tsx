/**
 * Generic lazy schema tree (M2). Renders one connection's tree as a FLAT
 * `<ul role="tree">` of visible rows — children are fetched on first expand
 * (store `toggleNode`) and cached until an explicit refresh. The first
 * segment of every node id is the literal kind, so ids are opaque here.
 *
 * Keyboard contract: ↑/↓ move focus, → expand-or-first-child, ←
 * collapse-or-parent, Enter selects, Space toggles-if-children-else-selects.
 * Mouse: click selects, double-click opens a table/view's grid tab (and
 * switches to the workspace) or toggles other containers, the caret toggles
 * AND selects.
 *
 * Pseudo-rows (non-treeitem `<li>`s) surface per-parent loading and
 * error+retry WITHOUT evicting cached children: a failed refresh keeps the
 * stale subtree and adds an error row under the parent.
 */

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { TreeNode } from "../api";
import { en as t } from "../i18n/en";
import {
  collapseAll,
  expandAll,
  refreshConnection,
  refreshNode,
  selectConnection,
  selectNode,
  toggleNode,
  useApp,
} from "../state/store";
import { openGridTab } from "../editor/workspace";
import { copyText } from "../util/clipboard";
import ContextMenu from "./ContextMenu";
import { Icon, kindIcon } from "./icons";

/** Fix #12: an open right-click context menu (viewport coords + target node). */
interface CtxMenu {
  x: number;
  y: number;
  node: TreeNode;
}

interface FlatRow {
  node: TreeNode;
  /** 1-based depth; root children are level 1. */
  level: number;
  /** Parent id ("" for root rows) — used by ArrowLeft. */
  parentId: string;
}

/** Render list entry: a tree row or a non-interactive note row. */
type Item =
  | { kind: "row"; row: FlatRow }
  | { kind: "note"; note: "loading" | "error"; parentId: string; level: number };

/** Type-ahead buffer window: keystrokes slower than this start a new buffer. */
const TYPE_AHEAD_MS = 600;

/**
 * I-2 keyboard type-ahead: find the next visible row (from `index`, wrapping)
 * whose label starts with `buf`, case-insensitively; when no row matches the
 * full buffer, fall back to its first character. Pure; exported for tests.
 */
export function findTypeAhead(rows: FlatRow[], index: number, buf: string): FlatRow | null {
  const n = rows.length;
  if (n === 0 || buf === "") return null;
  const needle = buf.toLowerCase();
  for (let step = 1; step <= n; step += 1) {
    const row = rows[(index + step) % n];
    if (row.node.label.toLowerCase().startsWith(needle)) return row;
  }
  const first = needle.charAt(0);
  for (let step = 1; step <= n; step += 1) {
    const row = rows[(index + step) % n];
    if (row.node.label.toLowerCase().startsWith(first)) return row;
  }
  return null;
}

export default function Tree({ connId }: { connId: string }) {
  const state = useApp();
  const tree = state.trees[connId];
  const rowRefs = useRef(new Map<string, HTMLLIElement>());
  // I-2 type-ahead buffer (accumulated printable keystrokes + last-key time).
  const typeAhead = useRef<{ buf: string; at: number }>({ buf: "", at: 0 });
  // Fix #12: right-click context menu state.
  const [ctxMenu, setCtxMenu] = useState<CtxMenu | null>(null);
  // Audit #133: every copy action used to drop the copyText result — on
  // success a "Copied" chip flashes in the toolbar for 1.5 s; the timer
  // never leaks across mounts.
  const [copiedFlash, setCopiedFlash] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    },
    [],
  );
  const flashCopied = (ok: boolean): void => {
    if (!ok) return;
    setCopiedFlash(true);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopiedFlash(false), 1500);
  };

  if (!tree) return null;

  // Flatten the visible rows: a node's children appear right after it when
  // expanded AND cached; loading/error notes sit directly under their
  // parent. Root-level notes (parentId "") are appended after everything.
  const items: Item[] = [];
  const rows: FlatRow[] = [];
  const walk = (nodes: TreeNode[], level: number, parentId: string): void => {
    for (const node of nodes) {
      const row: FlatRow = { node, level, parentId };
      items.push({ kind: "row", row });
      rows.push(row);
      if (!node.has_children) continue;
      if (tree.loading[node.id] === true && tree.nodes[node.id] === undefined) {
        items.push({ kind: "note", note: "loading", parentId: node.id, level: level + 1 });
      }
      const err = tree.errors[node.id];
      if (typeof err === "string" && err !== "") {
        items.push({ kind: "note", note: "error", parentId: node.id, level: level + 1 });
      }
      if (tree.expanded[node.id] === true && tree.nodes[node.id] !== undefined) {
        walk(tree.nodes[node.id], level + 1, node.id);
      }
    }
  };
  walk(tree.nodes[""] ?? [], 1, "");

  // Root-level loading/error notes (the root "parent" is the connection
  // itself; there is no row to attach them to).
  if (tree.loading[""] === true && tree.nodes[""] === undefined) {
    items.push({ kind: "note", note: "loading", parentId: "", level: 1 });
  }
  const rootErr = tree.errors[""];
  if (typeof rootErr === "string" && rootErr !== "") {
    items.push({ kind: "note", note: "error", parentId: "", level: 1 });
  }

  const focusRow = (id: string): void => {
    typeAhead.current = { buf: "", at: 0 }; // focus moved: next typing starts fresh
    rowRefs.current.get(id)?.focus();
  };

  const selectedId = state.selectedNode?.id ?? null;
  // Roving tabindex: the selected row owns tabIndex 0; when it is hidden
  // (its ancestor collapsed) or nothing is selected the first row does;
  // everything else is -1. The tree must never be left with zero tabbable
  // rows.
  const rovingId =
    selectedId !== null && rows.some((r) => r.node.id === selectedId)
      ? selectedId
      : (rows[0]?.node.id ?? null);

  const onRowKeyDown = (e: KeyboardEvent<HTMLLIElement>, row: FlatRow, index: number): void => {
    const { node } = row;
    // Audit #54: Ctrl/Cmd+C copies the focused row's label (same payload as
    // the context menu's "Copy name") — no selection needed.
    if ((e.ctrlKey || e.metaKey) && (e.key === "c" || e.key === "C")) {
      e.preventDefault();
      copyText(node.label).then(flashCopied);
      return;
    }
    switch (e.key) {
      case "ArrowDown": {
        e.preventDefault();
        const next = rows[index + 1];
        if (next) focusRow(next.node.id);
        break;
      }
      case "ArrowUp": {
        e.preventDefault();
        const prev = rows[index - 1];
        if (prev) focusRow(prev.node.id);
        break;
      }
      case "ArrowRight": {
        e.preventDefault();
        if (!node.has_children) break;
        if (tree.expanded[node.id] === true) {
          const kids = tree.nodes[node.id];
          if (kids !== undefined && kids.length > 0) focusRow(kids[0].id);
        } else {
          toggleNode(connId, node);
        }
        break;
      }
      case "ArrowLeft": {
        e.preventDefault();
        if (tree.expanded[node.id] === true) {
          toggleNode(connId, node);
        } else if (row.parentId !== "") {
          focusRow(row.parentId);
        }
        break;
      }
      case "Enter": {
        e.preventDefault();
        selectNode(node);
        break;
      }
      case " ": {
        e.preventDefault();
        if (node.has_children) toggleNode(connId, node);
        else selectNode(node);
        break;
      }
      default: {
        // I-2 type-ahead: a printable character jumps focus to the next
        // visible row whose label starts with the typed prefix (case-
        // insensitive, wrapping); repeated presses cycle candidates.
        if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) break;
        e.preventDefault();
        // Audit #156: onRowKeyDown runs only on real key events — the purity
        // rule cannot prove that for a component-local function, so the
        // Date.now here is a false positive, not render-phase work.
        // eslint-disable-next-line react-hooks/purity
        const now = Date.now();
        const prevBuf = typeAhead.current;
        const buf = now - prevBuf.at < TYPE_AHEAD_MS ? prevBuf.buf + e.key : e.key;
        const target = findTypeAhead(rows, index, buf);
        if (target !== null) {
          focusRow(target.node.id); // clears the buffer (focus moved)…
          typeAhead.current = { buf, at: now }; // …then re-arm it for the next keystroke
        } else {
          typeAhead.current = { buf: "", at: 0 }; // no match: start over next key
        }
        break;
      }
    }
  };

  const retryNote = (parentId: string): void => {
    if (parentId === "") void refreshConnection(connId);
    else void refreshNode(connId, parentId);
  };

  // I-2: breadcrumb of the selected node's expanded path — built from the
  // visible rows only (a hidden selection yields no crumbs).
  const selectedPath: FlatRow[] = [];
  {
    let cur = selectedId !== null ? rows.find((r) => r.node.id === selectedId) : undefined;
    while (cur !== undefined) {
      selectedPath.unshift(cur);
      const pid: string = cur.parentId;
      cur = pid === "" ? undefined : rows.find((r) => r.node.id === pid);
    }
  }

  /** Breadcrumb click: select the ancestor and focus/scroll its tree row. */
  const jumpTo = (row: FlatRow): void => {
    selectNode(row.node);
    focusRow(row.node.id);
    const el = rowRefs.current.get(row.node.id);
    if (el !== undefined && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  };

  return (
    <>
      {selectedPath.length > 1 && (
        <div className="nv-tree-crumb" aria-label={t.tree.path}>
          {selectedPath.map((r, i) => (
            <span key={r.node.id} className="nv-crumb-item">
              {i > 0 && (
                <span className="nv-crumb-sep" aria-hidden="true">
                  ›
                </span>
              )}
              <button
                type="button"
                className={i === selectedPath.length - 1 ? "nv-crumb-seg current" : "nv-crumb-seg"}
                title={r.node.label}
                onClick={() => jumpTo(r)}
              >
                {r.node.label}
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="nv-tree-toolbar">
        {/* Audit #69: whole-tree expand/collapse affordances (lazy-friendly:
            expand-all fetches one level past the loaded subtree per press). */}
        <button
          type="button"
          className="nv-icon-btn"
          title={t.tree.expandAll}
          aria-label={t.tree.expandAll}
          tabIndex={-1}
          onClick={() => expandAll(connId)}
        >
          <Icon name="layers" size={12} />
        </button>
        <button
          type="button"
          className="nv-icon-btn"
          title={t.tree.collapseAll}
          aria-label={t.tree.collapseAll}
          tabIndex={-1}
          onClick={() => collapseAll(connId)}
        >
          <Icon name="minus" size={12} />
        </button>
        {copiedFlash && (
          <span className="nv-tree-copied" role="status">
            {t.status.copied}
          </span>
        )}
      </div>
      <ul
      className="nv-tree"
      role="tree"
      aria-label={`${t.tree.title}: ${
        state.connections.find((c) => c.id === connId)?.name ?? connId
      }`}
    >
      {items.map((item) => {
        if (item.kind === "note") {
          const indent = { paddingLeft: `${(item.level - 1) * 16 + 24}px` };
          if (item.note === "loading") {
            return (
              <li key={`note-loading-${item.parentId}`} className="nv-tree-note" style={indent}>
                {t.tree.loading}
              </li>
            );
          }
          return (
            <li key={`note-error-${item.parentId}`} className="nv-tree-note error" style={indent}>
              <Icon name="alert" size={12} />
              <span className="nv-tree-note-text">{tree.errors[item.parentId]}</span>
              <button className="nv-btn sm" onClick={() => retryNote(item.parentId)}>
                {t.tree.retry}
              </button>
            </li>
          );
        }

        const { row } = item;
        const { node } = row;
        const expanded = node.has_children && tree.expanded[node.id] === true;
        const selected = selectedId === node.id;
        const qname =
          (node.kind === "table" || node.kind === "view") &&
          typeof node.meta.qualified_name === "string"
            ? (node.meta.qualified_name as string)
            : null;

        return (
          <li
            key={node.id}
            ref={(el) => {
              if (el) rowRefs.current.set(node.id, el);
              else rowRefs.current.delete(node.id);
            }}
            role="treeitem"
            aria-level={row.level}
            aria-expanded={node.has_children ? expanded : undefined}
            aria-selected={selected}
            tabIndex={rovingId === node.id ? 0 : -1}
            className={selected ? "nv-tree-row selected" : "nv-tree-row"}
            style={{ paddingLeft: `${(row.level - 1) * 16}px` }}
            onClick={() => selectNode(node)}
            onDoubleClick={() => {
              if (node.kind === "table" || node.kind === "view") {
                // Open the target's grid tab and switch to it. selectConnection
                // clears selectedNode so AppShell renders the workspace, which
                // hosts grid tabs. Re-opening the same node just activates.
                selectConnection(connId);
                openGridTab(connId, node.id, node.label);
              } else if (node.has_children) {
                toggleNode(connId, node);
              }
            }}
            onKeyDown={(e) => onRowKeyDown(e, row, rows.indexOf(row))}
            onContextMenu={(e) => {
              // Fix #12: right-click selects the row (standard tree UX) and
              // opens the context menu. stopPropagation keeps it from also
              // bubbling to the connection row's menu in Sidebar.
              e.preventDefault();
              e.stopPropagation();
              selectNode(node);
              setCtxMenu({ x: e.clientX, y: e.clientY, node });
            }}
          >
            {node.has_children ? (
              <button
                className={expanded ? "nv-tree-caret open" : "nv-tree-caret"}
                onClick={(e) => {
                  e.stopPropagation();
                  selectNode(node);
                  toggleNode(connId, node);
                }}
                onDoubleClick={(e) => e.stopPropagation()}
                title={expanded ? t.tree.collapse : t.tree.expand}
                aria-label={expanded ? t.tree.collapse : t.tree.expand}
                aria-expanded={expanded}
                tabIndex={-1}
              >
                <Icon name="chevronRight" size={12} />
              </button>
            ) : (
              <span className="nv-tree-caret-spacer" aria-hidden="true" />
            )}
            <span className="nv-tree-icon">
              <Icon name={kindIcon(node.kind)} size={14} />
            </span>
            <span className="nv-tree-label">{node.label}</span>
            <span className="nv-tree-actions">
              {node.has_children && (
                <button
                  className="nv-icon-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    void refreshNode(connId, node.id);
                  }}
                  title={t.tree.refresh}
                  aria-label={t.tree.refresh}
                  tabIndex={-1}
                >
                  <Icon name="refresh" size={12} />
                </button>
              )}
              <button
                className="nv-icon-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  copyText(node.label).then(flashCopied);
                }}
                title={t.tree.copyName}
                aria-label={t.tree.copyName}
                tabIndex={-1}
              >
                <Icon name="copy" size={12} />
              </button>
              {qname !== null && (
                <button
                  className="nv-icon-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    copyText(`SELECT TOP 100 * FROM ${qname}`).then(flashCopied);
                  }}
                  title={t.tree.copySelectTop}
                  aria-label={t.tree.copySelectTop}
                  tabIndex={-1}
                >
                  <Icon name="code" size={12} />
                </button>
              )}
            </span>
          </li>
        );
      })}
      </ul>
      {ctxMenu !== null && (
        // Fix #12/#22: shared clamped menu shell (scrim + Escape + edge clamp).
        <ContextMenu x={ctxMenu.x} y={ctxMenu.y} onClose={() => setCtxMenu(null)}>
            {(ctxMenu.node.kind === "table" || ctxMenu.node.kind === "view") && (
              <button
                type="button"
                className="nv-ctx-item"
                role="menuitem"
                onClick={() => {
                  setCtxMenu(null);
                  selectConnection(connId);
                  openGridTab(connId, ctxMenu.node.id, ctxMenu.node.label);
                }}
              >
                {t.tree.openInGrid}
              </button>
            )}
            {ctxMenu.node.has_children && (
              <button
                type="button"
                className="nv-ctx-item"
                role="menuitem"
                onClick={() => {
                  setCtxMenu(null);
                  toggleNode(connId, ctxMenu.node);
                }}
              >
                {tree.expanded[ctxMenu.node.id] === true ? t.tree.collapse : t.tree.expand}
              </button>
            )}
            {ctxMenu.node.has_children && (
              <button
                type="button"
                className="nv-ctx-item"
                role="menuitem"
                onClick={() => {
                  setCtxMenu(null);
                  void refreshNode(connId, ctxMenu.node.id);
                }}
              >
                {t.tree.refresh}
              </button>
            )}
            <button
              type="button"
              className="nv-ctx-item"
              role="menuitem"
              onClick={() => {
                setCtxMenu(null);
                copyText(ctxMenu.node.label).then(flashCopied);
              }}
            >
              {t.tree.copyName}
            </button>
            {(ctxMenu.node.kind === "table" || ctxMenu.node.kind === "view") &&
              typeof ctxMenu.node.meta.qualified_name === "string" && (
                <button
                  type="button"
                  className="nv-ctx-item"
                  role="menuitem"
                  onClick={() => {
                    setCtxMenu(null);
                    copyText(`SELECT TOP 100 * FROM ${ctxMenu.node.meta.qualified_name}`).then(
                      flashCopied,
                    );
                  }}
                >
                  {t.tree.copySelectTop}
                </button>
              )}
        </ContextMenu>
      )}
    </>
  );
}
