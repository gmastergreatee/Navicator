/**
 * M5 Stage B — the dock renderer. Recursively renders a DockLayout (the pure
 * engine, src/dock/layout.ts) into Blender-style docking surfaces:
 *
 * - split node  -> `.nv-split` with flex-sized children and draggable
 *   `.nv-split-bar` separators (pointer drag calls dockResize; the engine
 *   clamps to MIN_SPLIT and re-normalizes).
 * - group node  -> `.nv-dock-group` with a tab strip (click activates) and
 *   the active panel's host below.
 * - panel host  -> `.nv-panel` chrome (title, float, close) + the content
 *   supplied by the caller's `renderPanel` registry.
 * - floating    -> `.nv-dock-floating` overlay list (docked back via the
 *   engine's dockFloating / dockStore.dockBack) OUTSIDE the Tauri shell only —
 *   inside it, Fix E (E4) replaces the overlay with real per-panel
 *   WebviewWindows (src/dock/panelWindows.ts), so the renderer skips it.
 *
 * Stage C adds HTML5 drag & drop: tabs are drag sources (startDrag); docked
 * panel hosts are drop targets — the hover position resolves to one of nine
 * zones (dragStore.zoneAt) shown as a live overlay, and the drop delegates to
 * the engine's dropOn (dockStore.dockDrop).
 *
 * All mutations go through the dockStore actions; the renderer is pure view.
 */

import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { en as t } from "../i18n/en";
import { Icon } from "../components/icons";
import {
  type DockLayout,
  type DockNode,
  type FloatBox,
  type SplitNode,
  type DockZone,
  FLOAT_MIN_H,
  FLOAT_MIN_W,
  MIN_SPLIT,
  findNodeById,
  getFloatBox,
  panelTypeCollection,
  typeTitle,
} from "./layout";
import { dockActivate, dockBack, dockClose, dockDrop, dockFloat, dockMirrorFrom, dockMoveFloat, dockReorder, dockResize, dockRetype, dockStore } from "./dockStore";
import { openPanelPicker, useApp } from "../state/store";
import { clearDropTarget, endDrag, setDropTarget, startDrag, useDragStore, zoneAt } from "./dragStore";
import { scrollTabIntoView, useWheelHorizontalScroll } from "../util/wheelScroll";
import { tauriAvailable } from "../util/window";

/** The nine overlay cells, row-major. Corners/edges/center carry distinct
 *  affordance classes (acceptance: the gestures are visually distinct). */
const DROP_CELLS: { zone: DockZone; kind: "corner" | "edge" | "center" }[] = [
  { zone: "topLeft", kind: "corner" },
  { zone: "top", kind: "edge" },
  { zone: "topRight", kind: "corner" },
  { zone: "left", kind: "edge" },
  { zone: "center", kind: "center" },
  { zone: "right", kind: "edge" },
  { zone: "bottomLeft", kind: "corner" },
  { zone: "bottom", kind: "edge" },
  { zone: "bottomRight", kind: "corner" },
];

export interface DockRendererProps {
  layout: DockLayout;
  /** Content for a docked/floating panel id. */
  renderPanel: (panelId: string) => React.ReactNode;
  /** Optional legacy DOM id (contract anchors like #nv-connection-list). */
  getLegacyId?: (panelId: string) => string | undefined;
  /** Optional per-panel collapsed marker (data-collapsed=""). */
  isCollapsed?: (panelId: string) => boolean | undefined;
  /** Optional extra class for DOCKED panels only (e.g. the legacy
   *  `.nv-sidebar` contract anchor on the connections panel). */
  panelClassName?: (panelId: string) => string | undefined;
  /** Optional: which panels support VS-style collapse (auto-hide). The
   *  header collapse button renders only for these, docked ones. */
  collapsible?: (panelId: string) => boolean | undefined;
  /** Optional: collapse/expand toggle invoked from the panel header. */
  onCollapse?: (panelId: string) => void;
  /** Empty-workspace recovery (all panels closed): "New query" action,
   *  rendered only when a connection is selected (undefined = hidden). */
  onEmptyNewQuery?: () => void;
  /** Empty-workspace recovery: rebuild the active mode's default layout. */
  onEmptyReset?: () => void;
}

export default function DockRenderer(props: DockRendererProps) {
  const { layout, renderPanel, getLegacyId, isCollapsed, panelClassName, collapsible, onCollapse, onEmptyNewQuery, onEmptyReset } =
    props;
  return (
    <div className="nv-dock" data-layout-root={layout.root ? "docked" : "empty"}>
      {layout.root &&
        renderNode(layout, layout.root, renderPanel, getLegacyId, isCollapsed, panelClassName, collapsible, onCollapse)}
      {/* Fix E (E4): inside Tauri every floating panel is a real OS window
          (panelWindows.ts) — the in-window overlay would duplicate it. The
          overlay stays the degradation path for plain-browser dev/tests. */}
      {layout.floating.length > 0 && !tauriAvailable() && (
        <div className="nv-dock-floating" aria-label={t.dock.floating}>
          {layout.floating.map((panelId) => (
            <PanelHost
              key={panelId}
              layout={layout}
              panelId={panelId}
              renderPanel={renderPanel}
              getLegacyId={getLegacyId}
              isCollapsed={isCollapsed}
              collapsible={collapsible}
              onCollapse={onCollapse}
              docked={false}
              floatBox={getFloatBox(layout, panelId)}
            />
          ))}
        </div>
      )}
      {!layout.root && layout.floating.length === 0 && (
        /* Empty-workspace recovery: every panel closed — offer the ways back
           (one-shot new query, the panel picker, or the mode default). */
        <div className="nv-dock-empty-hint">
          <p className="nv-muted">{t.dock.emptyAllClosed}</p>
          <div className="nv-dock-empty-actions">
            {onEmptyNewQuery && (
              <button type="button" className="nv-btn primary" onClick={onEmptyNewQuery}>
                {t.dock.emptyNewQuery}
              </button>
            )}
            <button type="button" className="nv-btn" onClick={() => openPanelPicker()}>
              {t.dock.emptyOpenPanel}
            </button>
            {onEmptyReset && (
              <button type="button" className="nv-btn" onClick={onEmptyReset}>
                {t.dock.emptyReset}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function renderNode(
  layout: DockLayout,
  node: DockNode,
  renderPanel: DockRendererProps["renderPanel"],
  getLegacyId: DockRendererProps["getLegacyId"],
  isCollapsed: DockRendererProps["isCollapsed"],
  panelClassName: DockRendererProps["panelClassName"],
  collapsible: DockRendererProps["collapsible"],
  onCollapse: DockRendererProps["onCollapse"],
): React.ReactNode {
  if (node.kind === "group")
    return renderGroup(
      layout,
      node,
      renderPanel,
      getLegacyId,
      isCollapsed,
      panelClassName,
      collapsible,
      onCollapse,
    );
  return renderSplit(layout, node, renderPanel, getLegacyId, isCollapsed, panelClassName, collapsible, onCollapse);
}

function renderGroup(
  layout: DockLayout,
  node: Extract<DockNode, { kind: "group" }>,
  renderPanel: DockRendererProps["renderPanel"],
  getLegacyId: DockRendererProps["getLegacyId"],
  isCollapsed: DockRendererProps["isCollapsed"],
  panelClassName: DockRendererProps["panelClassName"],
  collapsible: DockRendererProps["collapsible"],
  onCollapse: DockRendererProps["onCollapse"],
): React.ReactNode {
  return (
    <div className="nv-dock-group" data-group-id={node.id}>
      <TabStrip layout={layout} node={node} />
      {node.panels.includes(node.active) && (
        <PanelHost
          layout={layout}
          panelId={node.active}
          renderPanel={renderPanel}
          getLegacyId={getLegacyId}
          isCollapsed={isCollapsed}
          panelClassName={panelClassName}
          collapsible={collapsible}
          onCollapse={onCollapse}
          docked
        />
      )}
    </div>
  );
}

/** The group's tab strip: click activates, arrow keys navigate (audit #50),
 *  and HTML5 drag reorders. Dropping a dragged tab onto another tab inserts
 *  it before (left half) or after (right half) the target — an accent
 *  insertion bar hints the landing spot; dropping onto a tab of ANOTHER group
 *  moves the panel into that group (moveToGroup). Hovering a tab clears the
 *  panel-host zone overlay (clearDropTarget) so the insertion bar is the only
 *  affordance while over the strip. */
function TabStrip({
  layout,
  node,
}: {
  layout: DockLayout;
  node: Extract<DockNode, { kind: "group" }>;
}) {
  const drag = useDragStore();
  const wheelScrollTabs = useApp().settings.wheelScrollTabs;
  const wheelScrollInvert = useApp().settings.wheelScrollInvert;
  const [hint, setHint] = useState<{ id: string; before: boolean } | null>(null);
  // Post-v1 dock pass: the wheel scrolls an overflowing strip horizontally, and
  // the active tab is scrolled into view whenever the selection changes (e.g.
  // keyboard activation walking past the edge).
  const stripRef = useRef<HTMLDivElement>(null);
  useWheelHorizontalScroll(stripRef, wheelScrollTabs, wheelScrollInvert);
  useEffect(() => {
    const strip = stripRef.current;
    if (strip === null) return;
    const tab = strip.querySelector<HTMLElement>(`[data-panel-id="${node.active}"]`);
    if (tab !== null) scrollTabIntoView(strip, tab);
  }, [node.active]);

  const landingBefore = (e: React.DragEvent<HTMLButtonElement>): boolean => {
    const rect = e.currentTarget.getBoundingClientRect();
    return e.clientX < rect.left + rect.width / 2;
  };

  const onTabDragOver = (e: React.DragEvent<HTMLButtonElement>, panelId: string): void => {
    if (drag.dragging === null || drag.dragging === panelId) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    clearDropTarget(); // suppress the host zone overlay while over the strip
    setHint({ id: panelId, before: landingBefore(e) });
  };

  const onTabDrop = (e: React.DragEvent<HTMLButtonElement>, panelId: string): void => {
    const src = drag.dragging;
    setHint(null);
    if (src === null || src === panelId) return;
    e.preventDefault();
    dockReorder(src, panelId, landingBefore(e));
    endDrag();
  };

  return (
    <div className="nv-tabstrip" role="tablist" ref={stripRef}>
      {node.panels.map((panelId) => {
        const active = panelId === node.active;
        const hintClass =
          hint !== null && hint.id === panelId
            ? hint.before
              ? " nv-tab-insert-before"
              : " nv-tab-insert-after"
            : "";
        return (
          <button
            key={panelId}
            type="button"
            role="tab"
            aria-selected={active}
            data-panel-id={panelId}
            className={(active ? "nv-tab active" : "nv-tab") + hintClass}
            onClick={() => dockActivate(panelId)}
            onKeyDown={(e) => {
              // Audit #50: ARIA tablist pattern — ArrowLeft/Right move focus
              // to the neighbouring tab and activate it (wrap at both ends).
              if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
              e.preventDefault();
              if (node.panels.length < 2) return;
              const idx = node.panels.indexOf(panelId);
              const dir = e.key === "ArrowRight" ? 1 : -1;
              const next = node.panels[(idx + dir + node.panels.length) % node.panels.length];
              dockActivate(next);
              // Scoped to the tab strip: the panel host also carries
              // data-panel-id, so a document-wide query would be ambiguous.
              e.currentTarget.parentElement
                ?.querySelector<HTMLElement>(`[data-panel-id="${next}"]`)
                ?.focus();
            }}
            draggable
            onDragStart={(e) => {
              e.dataTransfer?.setData("text/plain", panelId);
              if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
              startDrag(panelId);
            }}
            onDragOver={(e) => onTabDragOver(e, panelId)}
            onDrop={(e) => onTabDrop(e, panelId)}
            onDragLeave={() => setHint((h) => (h !== null && h.id === panelId ? null : h))}
            onDragEnd={() => {
              setHint(null);
              endDrag();
            }}
          >
            {layout.panels[panelId]?.title ?? panelId}
          </button>
        );
      })}
    </div>
  );
}

function renderSplit(
  layout: DockLayout,
  node: Extract<DockNode, { kind: "split" }>,
  renderPanel: DockRendererProps["renderPanel"],
  getLegacyId: DockRendererProps["getLegacyId"],
  isCollapsed: DockRendererProps["isCollapsed"],
  panelClassName: DockRendererProps["panelClassName"],
  collapsible: DockRendererProps["collapsible"],
  onCollapse: DockRendererProps["onCollapse"],
): React.ReactNode {
  return (
    <div
      className="nv-split"
      data-split-id={node.id}
      data-dir={node.dir}
      style={{ flexDirection: node.dir === "h" ? "row" : "column" }}
    >
      {node.children.map((child, i) => (
        <Fragment key={child.id}>
          {i > 0 && (
            <SplitBar
              splitId={node.id}
              index={i - 1}
              dir={node.dir}
              startSize={node.sizes[i - 1]}
            />
          )}
          <div
            className="nv-split-child"
            data-child-index={i}
            style={{
              flex: `${node.sizes[i]} 1 0`,
              minWidth: 0,
              minHeight: 0,
              display: node.sizes[i] === 0 ? "none" : undefined,
              overflow: "hidden",
            }}
          >
            {renderNode(
            layout,
            child,
            renderPanel,
            getLegacyId,
            isCollapsed,
            panelClassName,
            collapsible,
            onCollapse,
          )}
          </div>
        </Fragment>
      ))}
    </div>
  );
}

/** Drag-resize separator between split children `index-1` and `index`.
 *  Pointer drag computes the delta fraction along the split axis and calls
 *  dockResize; the engine clamps (MIN_SPLIT) and moves only that boundary. Audit #74:
 *  keyboard resize — arrow keys step ±SPLIT_KEY_STEP of the total, Enter /
 *  Backspace resets to an even split (the engine clamps/redistributes). */
export const SPLIT_KEY_STEP = 0.05;

function SplitBar({
  splitId,
  index,
  dir,
  startSize,
}: {
  splitId: string;
  index: number;
  dir: "h" | "v";
  startSize: number;
}) {
  const barRef = useRef<HTMLDivElement | null>(null);

  /** Live size of this child from the store (never the stale render prop). */
  const liveSize = (): number => {
    const node = findNodeById(dockStore.getState().layout.root, splitId);
    if (!node || node.kind !== "split") return startSize;
    return node.sizes[index] ?? startSize;
  };
  const liveChildCount = (): number => {
    const node = findNodeById(dockStore.getState().layout.root, splitId);
    return node !== null && node.kind === "split" ? node.children.length : 2;
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    // The "forward" key along the split axis grows the child BEFORE the bar;
    // the reverse key shrinks it (same direction the pointer drag uses).
    const grow = dir === "h" ? e.key === "ArrowRight" : e.key === "ArrowDown";
    const shrink = dir === "h" ? e.key === "ArrowLeft" : e.key === "ArrowUp";
    if (grow || shrink) {
      e.preventDefault();
      dockResize(splitId, index, liveSize() + (grow ? SPLIT_KEY_STEP : -SPLIT_KEY_STEP));
      return;
    }
    if (e.key === "Enter" || e.key === "Backspace") {
      e.preventDefault();
      // Even split: 1/n for this child; the engine redistributes the rest.
      dockResize(splitId, index, 1 / liveChildCount());
    }
  };

  const onPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      const host = barRef.current?.parentElement;
      if (!host) return;
      const rect = host.getBoundingClientRect();
      const total = dir === "h" ? rect.width : rect.height;
      if (total <= 0) return;
      const startPos = dir === "h" ? e.clientX : e.clientY;
      try {
        (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId);
      } catch {
        // jsdom/older environments: window listeners below still work.
      }

      const onMove = (ev: PointerEvent) => {
        const pos = dir === "h" ? ev.clientX : ev.clientY;
        const delta = (pos - startPos) / total;
        const next = Math.max(0, startSize + delta);
        dockResize(splitId, index, next);
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [splitId, index, dir, startSize],
  );

  return (
    <div
      ref={barRef}
      className="nv-split-bar"
      data-split-bar={splitId}
      role="separator"
      aria-orientation={dir === "h" ? "vertical" : "horizontal"}
      aria-label={t.dock.resizeSplit}
      title={t.dock.resizeSplit}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
    />
  );
}

function PanelHost({
  layout,
  panelId,
  renderPanel,
  getLegacyId,
  isCollapsed,
  panelClassName,
  collapsible,
  onCollapse,
  docked,
  floatBox,
}: {
  layout: DockLayout;
  panelId: string;
  renderPanel: DockRendererProps["renderPanel"];
  getLegacyId?: DockRendererProps["getLegacyId"];
  isCollapsed?: DockRendererProps["isCollapsed"];
  panelClassName?: DockRendererProps["panelClassName"];
  collapsible?: DockRendererProps["collapsible"];
  onCollapse?: DockRendererProps["onCollapse"];
  docked: boolean;
  /** GUI fix #192.2: floating-window geometry (only set for floating hosts). */
  floatBox?: FloatBox;
}) {
  const drag = useDragStore();
  const panel = layout.panels[panelId];
  if (!panel) return null;
  const legacy = getLegacyId?.(panelId);
  const extra = docked ? panelClassName?.(panelId) : undefined;

  // Stage C: a docked panel is a drop target. The hover position resolves to
  // one of nine zones; the drop delegates to the engine (dockDrop -> dropOn).
  const isTarget = docked && drag.dragging !== null && drag.targetId === panelId;

  const onDragOver = (e: React.DragEvent<HTMLElement>) => {
    if (!docked || drag.dragging === null) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    const rect = e.currentTarget.getBoundingClientRect();
    setDropTarget(panelId, zoneAt(rect, e.clientX, e.clientY));
  };
  const onDrop = (e: React.DragEvent<HTMLElement>) => {
    if (!docked || drag.dragging === null) return;
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    const zone = zoneAt(rect, e.clientX, e.clientY);
    dockDrop(drag.dragging, panelId, zone);
    endDrag();
  };

  // GUI fix #192.2: floating panels are freely movable windows. Dragging the
  // header moves the window (buttons/selects keep their own clicks); the
  // bottom-right grip resizes it. Both clamp to a MIN window and keep the
  // window at least partially inside the floating layer.
  const floating = !docked && floatBox !== undefined;
  const startFloatDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!floating || !floatBox) return;
    if ((e.target as HTMLElement).closest("button, select, input, a")) return;
    e.preventDefault();
    const layer = e.currentTarget.closest(".nv-dock-floating") as HTMLElement | null;
    const rect = layer?.getBoundingClientRect() ?? null;
    const startX = e.clientX;
    const startY = e.clientY;
    const start = floatBox;
    const onMove = (ev: PointerEvent) => {
      const vw = rect?.width ?? window.innerWidth;
      const vh = rect?.height ?? window.innerHeight;
      const x = Math.min(Math.max(start.x + ev.clientX - startX, -(start.w - 80)), Math.max(0, vw - 80));
      const y = Math.min(Math.max(start.y + ev.clientY - startY, -(start.h - 40)), Math.max(0, vh - 32));
      dockMoveFloat(panelId, { ...start, x, y });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };
  const startFloatResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!floating || !floatBox) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startY = e.clientY;
    const start = floatBox;
    const onMove = (ev: PointerEvent) => {
      dockMoveFloat(panelId, {
        ...start,
        w: Math.max(FLOAT_MIN_W, start.w + ev.clientX - startX),
        h: Math.max(FLOAT_MIN_H, start.h + ev.clientY - startY),
      });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  return (
    <section
      className={
        (extra ? `nv-panel ${extra}` : "nv-panel") + (floating ? " nv-float-window" : "")
      }
      data-panel-id={panelId}
      id={legacy}
      data-collapsed={isCollapsed?.(panelId) ? "" : undefined}
      style={
        floating && floatBox
          ? { left: floatBox.x, top: floatBox.y, width: floatBox.w, height: floatBox.h }
          : undefined
      }
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      <div className="nv-panel-head" onPointerDown={startFloatDrag}>
        <TypeSelect panelId={panelId} current={panel.type} layout={layout} />
        <span className="nv-panel-title">{panel.title}</span>
        <span className="nv-panel-actions">
          {/* VS-style auto-hide: collapsible panels carry a collapse icon in
              the header; while collapsed the panel shrinks to the labelled
              edge strip rendered by the caller (AppShell). */}
          {docked && collapsible?.(panelId) && onCollapse && (
            <button
              type="button"
              className="nv-icon-btn nv-panel-collapse"
              title={isCollapsed?.(panelId) ? t.sidebar.expand : t.sidebar.collapse}
              aria-label={isCollapsed?.(panelId) ? t.sidebar.expand : t.sidebar.collapse}
              onClick={() => onCollapse(panelId)}
            >
              <Icon name="chevronLeft" />
            </button>
          )}
          {docked && <MirrorHandle panelId={panelId} />}
          {/* Audit #75: on a FLOATING panel this button docks it back into
              the first docked group (dockBack); dockFloat is a no-op there. */}
          <button
            type="button"
            className="nv-icon-btn nv-panel-float"
            title={docked ? t.dock.float : t.dock.dockBack}
            aria-label={docked ? t.dock.float : t.dock.dockBack}
            onClick={() => (docked ? dockFloat(panelId) : dockBack(panelId))}
          >
            <Icon name="restore" />
          </button>
          <button
            type="button"
            className="nv-icon-btn nv-panel-close"
            title={t.dock.close}
            aria-label={t.dock.close}
            onClick={() => dockClose(panelId)}
          >
            <Icon name="x" />
          </button>
        </span>
      </div>
      <div className="nv-panel-body">{renderPanel(panelId)}</div>
      {floating && (
        <div
          className="nv-float-resize"
          aria-label={t.dock.resizeWindow}
          title={t.dock.resizeWindow}
          onPointerDown={startFloatResize}
        />
      )}
      {isTarget && (
        <div className="nv-drop-overlay" aria-hidden="true">
          {DROP_CELLS.map(({ zone, kind }) => (
            <div
              key={zone}
              className={
                `nv-drop-zone nv-drop-${kind}` +
                (drag.zone === zone ? " active" : "")
              }
              data-drop-zone={zone}
            />
          ))}
        </div>
      )}
    </section>
  );
}

/** Stage E — the Blender split→mirror gesture: drag this handle outward and
 *  the panel splits into a MIRROR of the same live window (same type/title,
 *  independent view state) on the dominant edge of the drag. GUI fix #192.1:
 *  a plain CLICK (below the drag threshold) or Enter/Space ALSO mirrors — the
 *  handle is a button and must work like one (mirror lands on the right,
 *  Blender-style adjacent split). Docked panels only — the engine's
 *  splitMirror needs a docked source. */
function MirrorHandle({ panelId }: { panelId: string }) {
  const onPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startY = e.clientY;
    let acted = false;
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (Math.abs(dx) < 12 && Math.abs(dy) < 12) return; // below threshold
      acted = true;
      cleanup();
      const edge =
        Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? "right" : "left") : dy > 0 ? "bottom" : "top";
      dockMirrorFrom(panelId, edge);
    };
    const onUp = () => {
      // GUI fix #192.1: pointerup below the threshold = a click → mirror right.
      if (!acted) dockMirrorFrom(panelId, "right");
      cleanup();
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };
  const onKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    dockMirrorFrom(panelId, "right");
  };
  return (
    <button
      type="button"
      className="nv-icon-btn nv-mirror-handle"
      title={t.dock.mirror}
      aria-label={t.dock.mirror}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
    >
      <Icon name="split" />
    </button>
  );
}

/** Stage D — the Blender converter: a type dropdown at the panel's top-left
 *  listing every window type (base types + live composite types). Selecting
 *  one converts the panel IN PLACE via the engine (dockRetype -> retypePanel;
 *  title follows the type). Composite types are derived from tab groups, so
 *  the lifecycle is automatic: a composite appears while any group holds 2+
 *  panels and drops from the collection when its last reference closes.
 *  The panel's CURRENT type is always offered (a stale composite on a
 *  dissolved group must remain selectable). */
function TypeSelect({
  panelId,
  current,
  layout,
}: {
  panelId: string;
  current: string;
  layout: DockLayout;
}) {
  const types = panelTypeCollection(layout);
  const options = types.includes(current) ? types : [current, ...types];
  return (
    <select
      className="nv-panel-type"
      aria-label={t.dock.type}
      title={t.dock.type}
      value={current}
      onChange={(e) => dockRetype(panelId, e.target.value)}
    >
      {options.map((type) => (
        <option key={type} value={type}>
          {typeTitle(type)}
        </option>
      ))}
    </select>
  );
}

/** Exported for tests: the minimum a split bar can shrink a child to. */
export { MIN_SPLIT };
export type { SplitNode };
