// The React Flow canvas of the dependency graph, shared by the normal graph and the Blast Radius preview. Nothing here writes.
import { useCallback, useEffect, useMemo, useRef, type KeyboardEvent } from 'react';
import { Background, BackgroundVariant, MarkerType, Panel, ReactFlow, useReactFlow, type Edge, type Node, type NodeChange } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { GraphView } from '../../../src/contract/graph';
import { EDGE_LABEL, layout, visible, describe, type StatusKey } from '../../../src/ui/graph-model';
import { nodeTypes, type NodeData } from './nodes';

export type Data = Omit<GraphView, 'ok'>;

// Fit policy. Text must stay readable, so a graph wider than the frame is panned, not shrunk: the zoom never drops below FLOOR
// when fitting automatically. The Fit button is the one place that fits everything, at any zoom.
const FLOOR = 0.75; const CEIL = 1.1; const PAD = 16;
const ARROW: Record<string, [number, number]> = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] };

interface CanvasProps {
  view: Data; hidden: Set<StatusKey>; selected: string | null; onSelect: (id: string | null) => void;
  /** Blast Radius only: ids of edges that are historical dependencies, and the id of the selected source node. */
  historical?: ReadonlySet<string>; sourceId?: string; label?: string;
}

export function Canvas({ view, hidden, selected, onSelect, historical, sourceId, label = 'Dependency graph. Use the List view for a text version.' }: CanvasProps) {
  const { setViewport, getViewport, zoomIn, zoomOut } = useReactFlow();
  const wrap = useRef<HTMLDivElement>(null);
  const touched = useRef(false); // true once the person has panned or zoomed: a later resize must not undo that
  const vis = useMemo(() => visible(view, hidden), [view, hidden]);
  const boxes = useMemo(() => layout(vis), [vis]);
  const now = Date.parse(view.generatedAt);
  // Nodes that stay at full strength while one is selected: it and its direct neighbours.
  const near = useMemo(() => {
    if (!selected) return null;
    const s = new Set([selected]);
    for (const e of vis.edges) { if (e.from === selected) s.add(e.to); if (e.to === selected) s.add(e.from); }
    return s;
  }, [vis, selected]);
  // Built once per graph. Selecting a node must not rebuild the others: React Flow skips objects whose identity is unchanged.
  const baseNodes: Node<NodeData>[] = useMemo(() => vis.nodes.map((n) => {
    const b = boxes.get(n.id)!;
    return { id: n.id, type: n.kind, position: { x: b.x, y: b.y }, width: b.w, height: b.h, data: { n, now, ...(n.id === sourceId ? { selectedSource: true } : {}) }, ariaLabel: n.id === sourceId ? `Selected source. ${describe(n)}` : describe(n) };
  }), [vis, boxes, now, sourceId]);
  const baseEdges: Edge[] = useMemo(() => vis.edges.map((e) => {
    const old = historical?.has(e.id) === true;
    return {
      id: e.id, source: e.from, target: e.to, type: 'smoothstep', className: `edge ${e.kind}${old ? ' historical' : ''}`,
      markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 }, ...(e.kind === 'supersedes' ? { label: EDGE_LABEL[e.kind] } : old ? { label: 'historical' } : {}),
      ariaLabel: old ? 'historical dependency' : EDGE_LABEL[e.kind],
    };
  }), [vis, historical]);
  const nodes = useMemo(() => baseNodes.map((n) => (n.id === selected ? { ...n, selected: true } : near && !near.has(n.id) ? { ...n, className: 'dim' } : n)), [baseNodes, selected, near]);
  const edges = useMemo(() => baseEdges.map((e) => {
    if (!selected) return e;
    return e.source === selected || e.target === selected ? { ...e, className: `${e.className} active` } : { ...e, className: `${e.className} dim` };
  }), [baseEdges, selected]);

  const bounds = useMemo(() => { let w = 0; let h = 0; for (const b of boxes.values()) { w = Math.max(w, b.x + b.w); h = Math.max(h, b.y + b.h); } return { w, h }; }, [boxes]);
  const fit = useCallback((floor: number) => {
    const el = wrap.current;
    if (!el || !bounds.w) return;
    const cw = el.clientWidth; const ch = el.clientHeight;
    if (!cw || !ch) return;
    const zoom = Math.min(CEIL, Math.max(floor, Math.min((cw - 2 * PAD) / bounds.w, (ch - 2 * PAD) / bounds.h)));
    const x = bounds.w * zoom + 2 * PAD <= cw ? (cw - bounds.w * zoom) / 2 : PAD; // wider than the frame: start at the left edge
    const y = bounds.h * zoom + 2 * PAD <= ch ? (ch - bounds.h * zoom) / 2 : PAD;
    void setViewport({ x, y, zoom }, { duration: 0 });
  }, [bounds, setViewport]);
  // Fit when the set of nodes changes (new focus or a filter), and again whenever the frame is resized. Not on selection.
  const sig = vis.nodes.map((n) => n.id).join('|');
  useEffect(() => { touched.current = false; const t = requestAnimationFrame(() => fit(FLOOR)); return () => cancelAnimationFrame(t); }, [sig, fit]);
  useEffect(() => {
    const el = wrap.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let t = 0;
    const ro = new ResizeObserver(() => { cancelAnimationFrame(t); t = requestAnimationFrame(() => { if (!touched.current) fit(FLOOR); }); });
    ro.observe(el);
    return () => { cancelAnimationFrame(t); ro.disconnect(); };
  }, [fit]);

  // The inspector drawer covers the right 340px on wide frames. Pan a selected node out from under it, once, when it is chosen.
  // The Blast Radius preview has no drawer, so it passes sourceId and skips this.
  useEffect(() => {
    const el = wrap.current; const b = selected ? boxes.get(selected) : undefined;
    if (sourceId !== undefined || !el || !b || el.clientWidth <= 820) return;
    const { x, y, zoom } = getViewport();
    const over = x + (b.x + b.w) * zoom - (el.clientWidth - 340 - PAD);
    if (over > 0) { touched.current = true; void setViewport({ x: x - over, y, zoom }, { duration: 0 }); }
  }, [selected]); // eslint-disable-line react-hooks/exhaustive-deps

  // Arrow keys move to the nearest node in that direction; Escape closes the inspector. Enter and Space select through React Flow.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') { onSelect(null); wrap.current?.focus(); return; }
    const dir = ARROW[e.key];
    const id = (e.target as HTMLElement).closest?.('.react-flow__node')?.getAttribute('data-id');
    const from = id ? boxes.get(id) : undefined;
    if (!dir || !id || !from) return;
    e.preventDefault();
    let best: string | null = null; let bestD = Infinity;
    for (const [oid, b] of boxes) {
      if (oid === id) continue;
      const dx = b.x + b.w / 2 - (from.x + from.w / 2); const dy = b.y + b.h / 2 - (from.y + from.h / 2);
      const along = dx * dir[0] + dy * dir[1];
      if (along <= 0) continue;
      const d = along + 2 * (dir[0] ? Math.abs(dy) : Math.abs(dx));
      if (d < bestD) { bestD = d; best = oid; }
    }
    if (!best) return;
    onSelect(best);
    const target = best;
    // Every node is rendered (no virtualisation), so the target exists already and can take focus at once.
    wrap.current?.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(target)}"]`)?.focus();
  };

  return (
    <div ref={wrap} className="canvas" tabIndex={-1} onKeyDown={onKeyDown}>
      <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} nodesDraggable={false} nodesConnectable={false} edgesFocusable={false}
        minZoom={0.15} maxZoom={1.75} proOptions={{ hideAttribution: true }}
        onMoveStart={(ev) => { if (ev) touched.current = true; }}
        onNodeClick={(_, n) => onSelect(n.id)}
        // Enter and Space on a focused node select it through React Flow, not through a click. Nodes are controlled here, so carry that change over.
        onNodesChange={(changes) => { for (const c of changes as unknown as NodeChange[]) if (c.type === 'select' && c.selected) onSelect(c.id); }} onPaneClick={() => onSelect(null)} aria-label={label}>
        <Background variant={BackgroundVariant.Dots} gap={20} size={1} />
        <Panel position="top-left" className="zoombar">
          <button type="button" aria-label="Zoom out" onClick={() => { touched.current = true; void zoomOut({ duration: 0 }); }}>−</button>
          <button type="button" aria-label="Zoom in" onClick={() => { touched.current = true; void zoomIn({ duration: 0 }); }}>+</button>
          <button type="button" aria-label="Fit the whole graph" onClick={() => { touched.current = false; fit(0.15); }}>Fit</button>
        </Panel>
      </ReactFlow>
    </div>
  );
}
