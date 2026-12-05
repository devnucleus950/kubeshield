'use client';
// The process graph (section 9) with React Flow, plus the selected-process panel.
// - Positions come from lib/graph/layout.ts (computed once on the server): nodes cannot be
//   dragged and nothing is re-laid out on render.
// - Keyboard: React Flow's own node focus is off (nodesFocusable false); each node is a
//   real <button>, in tree order, so Tab walks the tree and Enter selects.
// - The canvas is drawn only after mount: React Flow positions everything with inline
//   styles, which the server must not send (the CSP allows no style attributes). The
//   panel is rendered on the server as well.
import '@xyflow/react/dist/style.css';
import { Handle, MarkerType, Position, ReactFlow, ReactFlowProvider, useReactFlow, type Edge, type Node, type NodeProps } from '@xyflow/react';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type FocusEvent } from 'react';
import { NODE_H, type GraphEdge, type GraphNode, type GraphNodeData } from '../../lib/graph/layout';
import styles from './Graph.module.css';

type ProcNode = Node<GraphNodeData, 'proc'>;

const Selection = createContext<{ selected: string | null; select: (id: string) => void; reveal: (id: string) => void }>({
  selected: null,
  select: () => undefined,
  reveal: () => undefined,
});

const KIND_CLASS: Record<GraphNodeData['kind'], string> = {
  stub: styles.nodeStub!,
  plain: styles.nodePlain!,
  danger: styles.nodeDanger!,
  top: styles.nodeTop!,
};

function ProcessNodeView({ id, data }: NodeProps<ProcNode>) {
  const { selected, select, reveal } = useContext(Selection);
  const onFocus = (e: FocusEvent<HTMLButtonElement>) => {
    if (e.currentTarget.matches(':focus-visible')) reveal(id);
  };
  return (
    <>
      <Handle type="target" position={Position.Left} isConnectable={false} className={styles.handle} />
      <button
        type="button"
        className={`${styles.node} ${KIND_CLASS[data.kind]}`}
        aria-pressed={selected === id}
        aria-label={`${data.kind === 'stub' ? 'inferred process' : 'process'} ${data.label}, ${data.sub}${data.highest ? ', highest score in incident' : ''}`}
        data-node={id}
        data-kind={data.kind}
        onClick={() => select(id)}
        onFocus={onFocus}
      >
        <span className={styles.nodeLabel}>{data.label}</span>
        <span className={styles.nodeSub}>{data.sub}</span>
      </button>
      <Handle type="source" position={Position.Right} isConnectable={false} className={styles.handle} />
    </>
  );
}

const nodeTypes = { proc: ProcessNodeView };

function FitButton() {
  const { fitView } = useReactFlow();
  return (
    <button type="button" className={styles.fit} onClick={() => void fitView({ padding: 0.12, duration: 200 })}>
      fit
    </button>
  );
}

function Canvas({ nodes, edges }: { nodes: ProcNode[]; edges: Edge[] }) {
  const { setCenter, getZoom } = useReactFlow();
  const ctx = useContext(Selection);
  const reveal = useCallback(
    (id: string) => {
      const n = nodes.find((x) => x.id === id);
      if (n) void setCenter(n.position.x + (n.width ?? 0) / 2, n.position.y + NODE_H / 2, { zoom: getZoom(), duration: 150 });
    },
    [nodes, setCenter, getZoom],
  );
  const value = useMemo(() => ({ ...ctx, reveal }), [ctx, reveal]);
  return (
    <Selection.Provider value={value}>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        // A click handler is what makes React Flow give nodes pointer events (without one, and
        // with selection and dragging off, it sets pointer-events: none and the pane eats clicks).
        onNodeClick={(_, n) => ctx.select(n.id)}
        nodesDraggable={false}
        nodesConnectable={false}
        nodesFocusable={false}
        edgesFocusable={false}
        elementsSelectable={false}
        disableKeyboardA11y
        deleteKeyCode={null}
        selectionKeyCode={null}
        multiSelectionKeyCode={null}
        zoomOnDoubleClick={false}
        minZoom={0.2}
        maxZoom={2}
        fitView
        fitViewOptions={{ padding: 0.12 }}
        ariaLabelConfig={{ 'node.a11yDescription.keyboardDisabled': 'Tab moves between processes in tree order; Enter shows one.' }}
      />
    </Selection.Provider>
  );
}

export function GraphView({ nodes: model, edges: modelEdges, topId, container }: { nodes: GraphNode[]; edges: GraphEdge[]; topId: string | null; container: string }) {
  const [selected, setSelected] = useState<string | null>(topId ?? model[0]?.id ?? null);
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  // Stable arrays: built once per incident (section 14).
  const nodes = useMemo<ProcNode[]>(
    () => model.map((n) => ({ id: n.id, type: 'proc', position: { x: n.x, y: n.y }, width: n.w, height: NODE_H, data: n.data, draggable: false, selectable: false })),
    [model],
  );
  const edges = useMemo<Edge[]>(
    () =>
      modelEdges.map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
        type: 'step',
        className: e.danger ? styles.edgeDanger : styles.edge,
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: e.danger ? 'var(--signal-text)' : 'var(--muted)' },
        focusable: false,
      })),
    [modelEdges],
  );
  const ctx = useMemo(() => ({ selected, select: setSelected, reveal: () => undefined }), [selected]);
  const current = model.find((n) => n.id === selected)?.data ?? null;

  return (
    <div className={styles.split}>
      <section className={styles.canvasPanel} aria-label="Process graph">
        <div className={styles.canvasHead}>
          <span>{container} · processes behind detections only</span>
          <span className={styles.legend}>
            <span className={styles.legendSquare} aria-hidden="true" />
            credential access or later
          </span>
        </div>
        <ReactFlowProvider>
          <Selection.Provider value={ctx}>
            <div className={styles.canvas} data-testid="graph-canvas">
              {mounted ? <Canvas nodes={nodes} edges={edges} /> : <p className={styles.loading}>Drawing the graph…</p>}
            </div>
            <div className={styles.canvasFoot}>
              <span>Tab moves between processes in tree order; Enter shows one.</span>
              {mounted ? <FitButton /> : null}
            </div>
          </Selection.Provider>
        </ReactFlowProvider>
      </section>
      <SelectedPanel data={current} />
    </div>
  );
}

export function SelectedPanel({ data }: { data: GraphNodeData | null }) {
  if (!data) return <aside className={styles.side} aria-label="Selected process" />;
  const danger = data.kind === 'danger' || data.kind === 'top';
  return (
    <aside className={styles.side} aria-label="Selected process" aria-live="polite" data-testid="selected-process">
      <div className={styles.sideHead}>
        <p className={danger ? 'marker' : 'marker-muted'}>Selected process</p>
        <p className={styles.sideCmd}>{data.kind === 'stub' ? `${data.label} (inferred)` : data.command}</p>
      </div>
      <dl className={styles.facts}>
        <dt>pid</dt>
        <dd>
          {data.pid}
          {data.generation > 0 ? ` (reused, generation ${data.generation})` : ''}
        </dd>
        <dt>parent</dt>
        <dd>{data.parent ?? 'none recorded'}</dd>
        <dt>seen</dt>
        <dd>{data.seen}</dd>
        <dt>{data.rules.length > 1 ? 'rules' : 'rule'}</dt>
        <dd>
          {data.rules.length === 0
            ? 'none (inferred parent)'
            : data.rules.map((r) => (
                <span key={r.id} className={styles.ruleLine}>
                  {r.id}
                  {r.count > 1 ? ` ×${r.count}` : ''} {r.name ? r.name.toLowerCase() : ''}
                </span>
              ))}
        </dd>
        <dt>stage</dt>
        <dd>{data.stages.length ? data.stages.join(', ') : '-'}</dd>
        <dt>score</dt>
        <dd className={danger ? styles.dangerText : undefined}>
          {data.score === null ? '-' : data.highest ? `${data.score} · highest in incident` : data.score}
        </dd>
      </dl>
    </aside>
  );
}
