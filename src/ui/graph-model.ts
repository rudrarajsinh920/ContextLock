// Presentation logic for the dependency graph Frame: layout, status filtering, wording and the accessible list model.
// Pure and tested. The Frame bundle (static/graph) imports this file, so it must stay free of Node and Forge imports
// (type-only imports from the contract are erased). It lays out what getGraph returned and adds no relationship of its own.
import type { AssumptionNode, GraphEdge, GraphNode, GraphView, HiddenNode, IssueNode, SourceNode } from '../contract/graph';

// ---- status vocabulary --------------------------------------------------------------------------------------------
export type StatusKey = 'current' | 'needs-revalidation' | 'source-deleted' | 'unverifiable' | 'invalidated' | 'resolved';
export type Tone = 'success' | 'warning' | 'danger' | 'neutral';

/**
 * Colour is never the only signal: every status has its own label and glyph. The pairing follows the issue panel
 * (Needs review and Unverifiable share a hue; Invalidated and Source deleted share a hue).
 */
export const STATUS_MARK: Record<StatusKey, { label: string; glyph: string; tone: Tone }> = {
  current: { label: 'Current', glyph: '●', tone: 'success' },
  'needs-revalidation': { label: 'Needs review', glyph: '▲', tone: 'warning' },
  unverifiable: { label: 'Unverifiable', glyph: '?', tone: 'warning' },
  'source-deleted': { label: 'Source deleted', glyph: '✕', tone: 'danger' },
  invalidated: { label: 'Invalidated', glyph: '■', tone: 'danger' },
  resolved: { label: 'Resolved', glyph: '✓', tone: 'neutral' },
};
export const STATUS_ORDER: readonly StatusKey[] = ['needs-revalidation', 'source-deleted', 'unverifiable', 'invalidated', 'current', 'resolved'];

export const statusKey = (n: Pick<AssumptionNode, 'status' | 'resolution'>): StatusKey => (n.resolution ? 'resolved' : n.status);
export const statusLabel = (n: Pick<AssumptionNode, 'status' | 'resolution'>): string =>
  n.resolution ? (n.resolution.kind === 'superseded' ? 'Superseded' : 'Retired') : STATUS_MARK[n.status].label;

export const isAssumption = (n: GraphNode): n is AssumptionNode => n.kind === 'assumption';
export const isIssue = (n: GraphNode): n is IssueNode => n.kind === 'issue';
export const isSource = (n: GraphNode): n is SourceNode => n.kind === 'source';
export const isHidden = (n: GraphNode): n is HiddenNode => n.kind === 'hidden';

// ---- filtering ----------------------------------------------------------------------------------------------------
export interface Visible { nodes: GraphNode[]; edges: GraphEdge[] }

/**
 * Hides assumptions with a chosen status, then whatever only existed because of them: a source with no visible
 * assumption, an affected issue whose source is hidden. The focus issue always stays. Nothing is added.
 */
export function visible(view: Pick<GraphView, 'nodes' | 'edges'>, hiddenStatuses: ReadonlySet<StatusKey>): Visible {
  const keep = new Set<string>();
  for (const n of view.nodes) if (!isAssumption(n) && !isSource(n) && !isHidden(n)) keep.add(n.id);
  for (const n of view.nodes) if (isAssumption(n) && !hiddenStatuses.has(statusKey(n))) keep.add(n.id);
  // A source or hidden leaf stays only while some visible assumption depends on it.
  const dependedOn = new Set(view.edges.filter((e) => e.kind === 'depends' && keep.has(e.from)).map((e) => e.to));
  for (const n of view.nodes) if ((isSource(n) || isHidden(n)) && dependedOn.has(n.id)) keep.add(n.id);
  // An affected issue stays only while its source does.
  const affected = new Set(view.edges.filter((e) => e.kind === 'affects').map((e) => e.to));
  for (const n of view.nodes) {
    if (!isIssue(n) || !affected.has(n.id)) continue;
    if (view.edges.some((e) => e.kind === 'affects' && e.to === n.id && keep.has(e.from))) keep.add(n.id);
    else keep.delete(n.id);
  }
  // Issues that own a visible assumption stay (source-focus graphs have no "focus" issue).
  for (const e of view.edges) if (e.kind === 'has' && keep.has(e.to)) keep.add(e.from);
  return { nodes: view.nodes.filter((n) => keep.has(n.id)), edges: view.edges.filter((e) => keep.has(e.from) && keep.has(e.to)) };
}

export function statusCounts(view: Pick<GraphView, 'nodes'>): Record<StatusKey, number> {
  const c: Record<StatusKey, number> = { current: 0, 'needs-revalidation': 0, 'source-deleted': 0, unverifiable: 0, invalidated: 0, resolved: 0 };
  for (const n of view.nodes) if (isAssumption(n)) c[statusKey(n)]++;
  return c;
}

// ---- layout -------------------------------------------------------------------------------------------------------
export interface Box { x: number; y: number; w: number; h: number }
export const SIZE = { issue: { w: 264, h: 76 }, assumption: { w: 288, h: 112 }, source: { w: 264, h: 104 }, hidden: { w: 216, h: 56 } } as const;
const COLUMN_GAP = 96;
const ROW_GAP = 20;

/**
 * Four columns, left to right: issues, assumptions, sources, affected issues. Deterministic: the same graph always gets
 * the same positions. Each column is ordered by where its neighbours sit (barycentre), ties by id, to keep edges short.
 */
export function layout(g: Visible): Map<string, Box> {
  const affected = new Set(g.edges.filter((e) => e.kind === 'affects').map((e) => e.to));
  const col = (n: GraphNode): number => (n.kind === 'issue' ? (affected.has(n.id) ? 3 : 0) : n.kind === 'assumption' ? 1 : 2);
  const cols: GraphNode[][] = [[], [], [], []];
  for (const n of g.nodes) cols[col(n)]!.push(n);

  const pos = new Map<string, number>();
  const place = (nodes: GraphNode[]) => nodes.forEach((n, i) => pos.set(n.id, i));
  const num = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true });

  cols[0]!.sort((a, b) => Number(isIssue(b) && b.focus) - Number(isIssue(a) && a.focus) || (isIssue(a) && isIssue(b) ? num(a.key, b.key) : 0) || num(a.id, b.id));
  place(cols[0]!);
  const owner = new Map(g.edges.filter((e) => e.kind === 'has').map((e) => [e.to, e.from]));
  cols[1]!.sort((a, b) => (pos.get(owner.get(a.id) ?? '') ?? 0) - (pos.get(owner.get(b.id) ?? '') ?? 0)
    || STATUS_ORDER.indexOf(isAssumption(a) ? statusKey(a) : 'current') - STATUS_ORDER.indexOf(isAssumption(b) ? statusKey(b) : 'current') || num(a.id, b.id));
  place(cols[1]!);
  const mean = (id: string, edges: GraphEdge[], side: 'from' | 'to'): number => {
    const other = side === 'from' ? 'to' : 'from';
    const xs = edges.filter((e) => e[side] === id).map((e) => pos.get(e[other]) ?? 0);
    return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
  };
  const dep = g.edges.filter((e) => e.kind === 'depends');
  cols[2]!.sort((a, b) => mean(a.id, dep, 'to') - mean(b.id, dep, 'to') || num(a.id, b.id));
  place(cols[2]!);
  const aff = g.edges.filter((e) => e.kind === 'affects');
  cols[3]!.sort((a, b) => mean(a.id, aff, 'to') - mean(b.id, aff, 'to') || (isIssue(a) && isIssue(b) ? num(a.key, b.key) : 0) || num(a.id, b.id));
  place(cols[3]!);

  const sizeOf = (n: GraphNode) => SIZE[n.kind];
  const heights = cols.map((c) => c.reduce((h, n) => h + sizeOf(n).h, 0) + Math.max(0, c.length - 1) * ROW_GAP);
  const tallest = Math.max(0, ...heights);
  const out = new Map<string, Box>();
  let x = 0;
  cols.forEach((c, i) => {
    if (!c.length) return;
    let y = (tallest - heights[i]!) / 2;
    const width = Math.max(...c.map((n) => sizeOf(n).w));
    for (const n of c) { const s = sizeOf(n); out.set(n.id, { x, y, w: s.w, h: s.h }); y += s.h + ROW_GAP; }
    x += width + COLUMN_GAP;
  });
  return out;
}

// ---- wording ------------------------------------------------------------------------------------------------------
export const EDGE_LABEL: Record<GraphEdge['kind'], string> = {
  has: 'has assumption', depends: 'depends on', supersedes: 'superseded by', affects: 'also depends on this section',
};

export const sourceTitle = (s: SourceNode): string => (s.sectionKey ? s.sectionKey : 'Whole page');

/** The Confluence page title when the viewer's lookup returned one, otherwise the page id: never an empty label. */
export const pageLabel = (s: SourceNode): string => s.pageTitle ?? `Page ${s.pageId}`;

/**
 * True when ContextLock detected a change in this section and an open assumption on it waits for a person.
 * Not a version comparison: a page can gain versions through edits elsewhere while this section stays the same,
 * and a closed assumption that pinned an older version is history. It says a change was detected, not that anything is wrong.
 */
export const sourceChanged = (s: Pick<SourceNode, 'changeDetected'>): boolean => s.changeDetected;

/** Versions pinned only by closed assumptions, shown as history next to the live ones. */
export const historicalVersions = (s: Pick<SourceNode, 'pinnedVersions' | 'activePinnedVersions'>): number[] => s.pinnedVersions.filter((v) => !s.activePinnedVersions.includes(v));

/** "v3 pinned, v4 latest" — the two numbers a person compares. */
export function versionLine(n: Pick<AssumptionNode, 'pinnedVersion' | 'observedVersion'>): string | null {
  if (n.pinnedVersion === undefined) return null;
  return n.observedVersion !== undefined && n.observedVersion !== n.pinnedVersion ? `v${n.pinnedVersion} pinned · v${n.observedVersion} latest` : `v${n.pinnedVersion} pinned`;
}

export function sourceVersionLine(s: SourceNode): string {
  const active = s.activePinnedVersions.map((v) => `v${v}`).join(', ');
  const base = `${active || 'no open assumption'} pinned · v${s.latestObservedVersion} latest`;
  const old = historicalVersions(s);
  return old.length ? `${base} · earlier ${old.map((v) => `v${v}`).join(', ')} superseded` : base;
}

export const jiraHref = (key: string): string | null => (/^[A-Z][A-Z0-9_]*-\d+$/.test(key) ? `/browse/${key}` : null);
export const confluenceHref = (pageId: string): string | null => (/^\d{1,20}$/.test(pageId) ? `/wiki/pages/viewpage.action?pageId=${pageId}` : null);

/** One accessible description per node, used for aria-labels and the list view. */
export function describe(n: GraphNode): string {
  switch (n.kind) {
    case 'issue': return `Issue ${n.key}, ${n.summary || 'no summary'}${n.focus ? ', focus' : ''}`;
    case 'assumption': return `Assumption, ${statusLabel(n)}: ${n.text}`;
    case 'source': return `Confluence section ${sourceTitle(n)} on ${pageLabel(n)}, ${sourceVersionLine(n)}`;
    case 'hidden': return 'Restricted source. You cannot read this page.';
  }
}

// ---- list view ----------------------------------------------------------------------------------------------------
export interface ListGroup { id: string; heading: string; rows: { id: string; label: string; detail: string; status?: StatusKey }[] }

/** The same graph as text: what is pinned to what, then which other issues share a section. Every row is a node. */
export function listModel(g: Visible): ListGroup[] {
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const target = new Map(g.edges.filter((e) => e.kind === 'depends').map((e) => [e.from, byId.get(e.to)]));
  const out: ListGroup[] = [];
  const assumptions = g.nodes.filter(isAssumption);
  const owner = new Map(g.edges.filter((e) => e.kind === 'has').map((e) => [e.to, byId.get(e.from)]));
  const pinned = [...assumptions].sort((a, b) => STATUS_ORDER.indexOf(statusKey(a)) - STATUS_ORDER.indexOf(statusKey(b)) || a.id.localeCompare(b.id, 'en', { numeric: true }));
  if (pinned.length) {
    out.push({
      id: 'assumptions', heading: `Assumptions (${pinned.length})`,
      rows: pinned.map((a) => {
        const t = target.get(a.id);
        const where = !t ? 'No source' : isSource(t) ? `${sourceTitle(t)} on ${pageLabel(t)}` : 'Restricted source';
        const o = owner.get(a.id);
        const sup = g.edges.find((e) => e.kind === 'supersedes' && e.from === a.id);
        const to = sup ? byId.get(sup.to) : undefined;
        return {
          id: a.id, label: a.text, status: statusKey(a),
          detail: [`${statusLabel(a)}`, o && isIssue(o) ? o.key : '', where, versionLine(a) ?? '', to && isAssumption(to) ? `superseded by “${to.text}”` : ''].filter(Boolean).join(' · '),
        };
      }),
    });
  }
  const issues = g.nodes.filter(isIssue).filter((n) => g.edges.some((e) => e.kind === 'affects' && e.to === n.id));
  if (issues.length) {
    out.push({
      id: 'affected', heading: `Other issues on the same sections (${issues.length})`,
      rows: issues.map((i) => {
        const e = g.edges.find((x) => x.kind === 'affects' && x.to === i.id);
        const src = e ? byId.get(e.from) : undefined;
        return { id: i.id, label: `${i.key} ${i.summary}`.trim(), detail: [i.jiraStatus, src && isSource(src) ? sourceTitle(src) : '', e?.count ? `${e.count} ${e.count === 1 ? 'assumption' : 'assumptions'}` : ''].filter(Boolean).join(' · ') };
      }),
    });
  }
  return out;
}

/** Wording for the error codes getGraph can return. */
export const GRAPH_ERROR: Record<string, { title: string; text: string }> = {
  'not-found': { title: 'Nothing to show', text: 'This issue or page does not exist, or you cannot access it.' },
  forbidden: { title: 'Jira search is not available to you', text: 'ContextLock searches Jira as you, and Jira refused.' },
  transient: { title: 'Jira did not respond', text: 'Try again in a moment. No graph is shown rather than a wrong one.' },
  'bad-request': { title: 'That is not a valid issue key', text: 'Use a full issue key such as PAY-123.' },
  // The key passed the check in the page, so the server refused something else (for example the request itself). Never blame the key.
  'request-rejected': { title: 'The request was not accepted', text: 'Reload the page and try again. If it keeps happening, ask your ContextLock administrator to check the app logs.' },
};
export const graphError = (code: string) => GRAPH_ERROR[code] ?? { title: 'Something went wrong', text: 'Reload the page and try again.' };
