// The four node designs. Each shows what it is, its status (glyph + word, never colour alone) and the one fact a person
// compares first. Layout is CSS classes only: the Frame runs without 'unsafe-inline' styles.
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import type { GraphNode } from '../../../src/contract/graph';
import { describe, isAssumption, pageLabel, sourceChanged, sourceTitle, sourceVersionLine, statusKey, statusLabel, STATUS_MARK, versionLine } from '../../../src/ui/graph-model';
import { relativeTime } from '../../../src/ui/view-model';
import { STALE_AFTER_HOURS } from '../../../src/contract/model';

export interface NodeData extends Record<string, unknown> { n: GraphNode; now: number; /** Blast Radius: the source being previewed. */ selectedSource?: boolean }
type P = NodeProps<Node<NodeData>>;

const Pill = ({ k, label }: { k: keyof typeof STATUS_MARK; label: string }) => (
  <span className={`pill tone-${STATUS_MARK[k].tone}`}><span aria-hidden="true">{STATUS_MARK[k].glyph}</span>{label}</span>
);
const Handles = () => (<><Handle type="target" position={Position.Left} isConnectable={false} /><Handle type="source" position={Position.Right} isConnectable={false} /></>);

export function IssueNodeView({ data, selected }: P) {
  const n = data.n;
  if (n.kind !== 'issue') return null;
  return (
    <div className={`node issue${n.focus ? ' focus' : ''}${selected ? ' selected' : ''}`} aria-label={describe(n)}>
      <Handles />
      <div className="eyebrow"><span>{n.focus ? 'Focus issue' : 'Issue'}</span><span>{n.jiraStatus || 'No status'}</span></div>
      <div className="title mono">{n.key}</div>
      <div className="body clamp2">{n.summary || 'No summary'}</div>
    </div>
  );
}

export function AssumptionNodeView({ data, selected }: P) {
  const n = data.n;
  if (!isAssumption(n)) return null;
  const v = versionLine(n);
  return (
    <div className={`node assumption st-${statusKey(n)}${selected ? ' selected' : ''}`} aria-label={describe(n)}>
      <Handles />
      <div className="eyebrow"><Pill k={statusKey(n)} label={statusLabel(n)} /><span className="mono">{n.issueKey}</span></div>
      <div className="body clamp3">{n.text}</div>
      <div className="meta">{v ?? 'Source not visible to you'}</div>
    </div>
  );
}

export function SourceNodeView({ data, selected }: P) {
  const n = data.n;
  if (n.kind !== 'source') return null;
  const overdue = n.checkedAt !== undefined && data.now - Date.parse(n.checkedAt) > STALE_AFTER_HOURS * 3_600_000;
  // Only an open assumption pinned to an older version is a risk. An older version pinned by a closed assumption is history.
  const changed = sourceChanged(n);
  return (
    <div className={`node source${changed ? ' changed' : ''}${data.selectedSource ? ' chosen' : ''}${selected ? ' selected' : ''}`} aria-label={describe(n)}>
      <Handles />
      <div className="eyebrow"><span>{data.selectedSource ? 'Selected source' : 'Confluence'}</span><span className="mono">{n.pageId}</span></div>
      <div className="title clamp1">{pageLabel(n)}</div>
      <div className="body clamp1">{sourceTitle(n)}</div>
      <div className="meta">{sourceVersionLine(n)}</div>
      <div className={`meta${overdue ? ' warn' : ''}`}>{n.checkedAt ? `${overdue ? 'Check overdue, last ' : 'Checked '}${relativeTime(n.checkedAt, data.now) ?? ''}` : 'Never checked'}</div>
    </div>
  );
}

export function HiddenNodeView({ selected, data }: P) {
  return (
    <div className={`node hidden${selected ? ' selected' : ''}`} aria-label={describe(data.n)}>
      <Handles />
      <div className="body"><span aria-hidden="true">🔒 </span>Restricted source</div>
    </div>
  );
}

export const nodeTypes = { issue: IssueNodeView, assumption: AssumptionNodeView, source: SourceNodeView, hidden: HiddenNodeView };
