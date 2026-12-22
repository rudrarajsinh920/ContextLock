// Blast Radius preview: the issues that directly depend on one section of one Confluence page, what changed, and what supports it.
// Read-only. It shows what getBlastRadius returned, in the words of src/ui/blast-model.ts, and offers a link to each issue so a
// person can decide in the issue panel. It never says the list is complete, and an empty list is never read as "nothing affected".
import { useEffect, useMemo, useRef, useState } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import {
  activeBreakdown, BLAST_DISCLOSURE, BLAST_EMPTY, blastError, blastGraph, blastIssues, blastMetrics, blastNotices, blastPhase, evidenceEntries, PHASE_TEXT, sourceFacts,
  type AssumptionRow, type BlastData, type BlastState, type EvidenceEntry, type IssueRow,
} from '../../../src/ui/blast-model';
import { STATUS_MARK, type StatusKey } from '../../../src/ui/graph-model';
import { jiraHref } from '../../../src/ui/graph-model';
import { Canvas } from './Canvas';

// One stable empty set: a fresh Set per render would make Canvas refit and drop the user's pan and zoom.
const NO_HIDDEN = new Set<StatusKey>();
import { Icon } from './icons';
import { DiffText } from './Inspector';
import { STATUS_ICON, Skeleton } from './parts';

type Loaded = Extract<BlastState, { phase: 'ready' }>;
type Pending = Exclude<BlastState, { phase: 'idle' }>;
interface Props { state: Pending; sourceId: string; onBack: () => void; onRetry: () => void; onOpen: (path: string) => void }

const EVIDENCE_TITLE = { change: 'Detected change', excerpt: 'Pinned text', omitted: 'Evidence left out', none: 'No excerpt stored' } as const;
const EVIDENCE_WORD = { change: 'Change evidence', excerpt: 'Pinned text only', omitted: 'Evidence left out', none: 'No excerpt stored' } as const;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function Mark({ row }: { row: Pick<AssumptionRow, 'state' | 'label'> }) {
  return <span className={`schip tone-${STATUS_MARK[row.state].tone}`}><Icon name={STATUS_ICON[row.state]} size={12} />{row.label}</span>;
}

function Facts({ v }: { v: BlastData }) {
  const f = sourceFacts(v);
  return (
    <dl className="facts">
      <div><dt>Page</dt><dd>{f.page}</dd></div>
      <div><dt>Section</dt><dd>{f.section}</dd></div>
      {v.source.scope === 'section' ? <div><dt>Heading occurrence</dt><dd>{f.occurrence}</dd></div> : null}
      <div><dt>Pinned version</dt><dd>{f.pinned ?? 'None listed'}{f.earlier ? <span className="meta"> · earlier {f.earlier}, historical</span> : null}</dd></div>
      <div><dt>Latest observed version</dt><dd>{f.latestObserved ?? 'None listed'}<span className="meta block">{f.latestNote}</span></dd></div>
      <div><dt>Last source check</dt><dd>{f.checkedAt ?? 'None listed'}</dd></div>
    </dl>
  );
}

function Entry({ e, shown, onOpen }: { e: EvidenceEntry; shown: boolean; onOpen: (p: string) => void }) {
  const first = e.users[0];
  const href = first ? jiraHref(first.issueKey) : null;
  return (
    <article className={`evidence${shown ? ' current' : ''}`} aria-label={EVIDENCE_TITLE[e.kind]}>
      <h3>{EVIDENCE_TITLE[e.kind]}</h3>
      {e.kind === 'change' ? (
        <>
          <p>{e.reasonText} Observed in v{e.observedVersion}.</p>
          {e.diff ? <DiffText diff={e.diff} /> : <p className="meta">No excerpt comparison is available for this change.</p>}
          {e.suggestion ? <p className="meta">The matching section is only a suggestion. A person must confirm it.</p> : null}
        </>
      ) : null}
      {e.kind === 'excerpt' ? <><p className="excerpt">{e.excerpt}</p><p className="meta">ContextLock has not detected a change against this pinned text.</p></> : null}
      {e.kind === 'omitted' ? (
        <>
          <p>This evidence was left out of the preview. ContextLock does not guess it.</p>
          {first && href ? <button type="button" className="btn" onClick={() => onOpen(href)}>Inspect {first.issueKey} in Jira</button> : null}
        </>
      ) : null}
      {e.kind === 'none' ? <p className="meta">No excerpt was stored for these assumptions.</p> : null}
      {e.users.length ? (
        <>
          <p className="sub">Applies to</p>
          <ul className="applies">
            {e.users.map((u) => (
              <li key={`${u.issueKey}:${u.assumptionId}`}><span className="mono strong">{u.issueKey}</span> {u.text}<span className="meta block">Pinned v{u.pinned}{u.historical ? ' · historical' : ''}</span></li>
            ))}
          </ul>
        </>
      ) : null}
    </article>
  );
}

function Evidence({ v, focus, onClear, onOpen }: { v: BlastData; focus: Set<string> | null; onClear: () => void; onOpen: (p: string) => void }) {
  const all = useMemo(() => evidenceEntries(v), [v]);
  const entries = focus ? all.filter((e) => focus.has(e.id)) : all;
  return (
    <section className="panel" aria-labelledby="blast-evidence">
      <h2 id="blast-evidence">Evidence</h2>
      <Facts v={v} />
      {focus ? <p className="meta">Showing the evidence for the selection. <button type="button" className="link" onClick={onClear}>Show all evidence</button></p> : null}
      {entries.length ? entries.map((e) => <Entry key={e.id} e={e} shown={focus !== null} onOpen={onOpen} />) : <p className="meta">No evidence is listed because no dependants were listed.</p>}
    </section>
  );
}

function AssumptionItem({ a, selected, onSelect }: { a: AssumptionRow; selected: boolean; onSelect: () => void }) {
  return (
    <li>
      <button type="button" className={`arow${selected ? ' selected' : ''}${a.historical ? ' old' : ''}`} aria-pressed={selected} onClick={onSelect}>
        <span className="arow-top"><Mark row={a} /><span className="meta">{EVIDENCE_WORD[a.evidence]}</span></span>
        <span className="arow-text">{a.text}</span>
        <span className="meta">Pinned v{a.pinned} · latest observed v{a.observed}</span>
        {a.unverifiable ? <span className="meta">{a.unverifiable}</span> : null}
        {a.followUp ? <span className="meta">Follow-up {a.followUp}</span> : null}
      </button>
    </li>
  );
}

function Issue({ r, sel, onSelect, onOpen }: { r: IssueRow; sel: string | null; onSelect: (id: string) => void; onOpen: (p: string) => void }) {
  return (
    <li className="issue-row">
      <div className="issue-head">
        <h3><button type="button" className="link mono" aria-pressed={sel === r.id} onClick={() => onSelect(r.id)}>{r.key}</button><span className="issue-sum">{r.summary || 'No summary'}</span></h3>
        {r.href ? <button type="button" className="btn" onClick={() => onOpen(r.href!)}>{r.needsReview ? `Review ${r.key} in Jira` : `View ${r.key}`}</button> : null}
      </div>
      <p className="issue-meta meta">
        <span>{r.jiraStatus || 'No status'}</span>
        <span>On this section: <Mark row={{ state: r.context, label: r.context === 'resolved' ? 'Historical only' : STATUS_MARK[r.context].label }} /></span>
        <span>{EVIDENCE_WORD[r.evidence]}</span>
      </p>
      {r.active.length ? (
        <>
          <h4>Active dependencies ({r.active.length})</h4>
          <ul className="alist">{r.active.map((a) => <AssumptionItem key={a.id} a={a} selected={sel === a.id} onSelect={() => onSelect(a.id)} />)}</ul>
        </>
      ) : null}
      {r.historical.length ? (
        <>
          <h4>Historical dependencies ({r.historical.length})</h4>
          <p className="meta">A person retired or replaced these. They do not count as active.</p>
          <ul className="alist">{r.historical.map((a) => <AssumptionItem key={a.id} a={a} selected={sel === a.id} onSelect={() => onSelect(a.id)} />)}</ul>
        </>
      ) : null}
    </li>
  );
}

function Ready({ s, sourceId, onBack, onRetry, onOpen }: Props & { s: Loaded }) {
  const v = s.view;
  const [mode, setMode] = useState<'list' | 'graph'>('list');
  const [sel, setSel] = useState<string | null>(null);
  const rows = useMemo(() => blastIssues(v), [v]);
  const phase = blastPhase(v);
  const notices = blastNotices(v);
  const graph = useMemo(() => blastGraph(v, sourceId), [v, sourceId]);
  const focus = useMemo(() => {
    if (!sel) return null;
    const issue = rows.find((r) => r.id === sel);
    if (issue) return new Set([...issue.active, ...issue.historical].map((a) => a.evidenceId));
    const a = rows.flatMap((r) => [...r.active, ...r.historical]).find((x) => x.id === sel);
    return a ? new Set([a.evidenceId]) : null;
  }, [rows, sel]);
  const breakdown = activeBreakdown(v);
  const f = sourceFacts(v);
  return (
    <>
      <header className="blast-head">
        <div>
          <h2 id="blast-title" tabIndex={-1}>Blast radius</h2>
          <p className="muted">{f.page} · {f.section}{v.source.scope === 'section' && f.occurrence > 1 ? ` · heading ${f.occurrence}` : ''}</p>
        </div>
        {phase !== 'empty' ? (
          <div className="seg" role="group" aria-label="View">
            <button type="button" aria-pressed={mode === 'list'} onClick={() => setMode('list')}>List</button>
            <button type="button" aria-pressed={mode === 'graph'} onClick={() => setMode('graph')}>Graph</button>
          </div>
        ) : null}
        <button type="button" className="btn" onClick={onBack}>Back to graph</button>
      </header>

      <p className="disclosure" role="note"><Icon name="search" size={16} />{BLAST_DISCLOSURE}</p>
      {notices.map((n) => (
        <div key={n.id} className="notice" role="status"><p>{n.text}</p>{n.retry ? <button type="button" className="btn" onClick={onRetry}>Retry</button> : null}</div>
      ))}

      <ul className="metrics" aria-label="Counts of what was listed">
        {blastMetrics(v).map((m) => (
          <li key={m.id} className={m.id === 'historical' ? 'tone-neutral' : m.value > 0 && m.id !== 'active-issues' ? 'tone-warning' : ''}>
            <strong>{m.value}</strong><span className="strong">{m.label}</span><span className="meta">{m.detail}</span>
          </li>
        ))}
      </ul>
      {breakdown.length ? (
        <p className="breakdown meta">Listed active assumptions: {breakdown.map((b) => <span key={b.key} className={`schip tone-${STATUS_MARK[b.key].tone}`}><Icon name={STATUS_ICON[b.key]} size={12} />{b.label} {b.count}</span>)}</p>
      ) : null}
      <p className="phase">{PHASE_TEXT[phase]}</p>
      <span className="sr-only" role="status">{phase === 'empty' ? BLAST_EMPTY : `Preview loaded. ${plural(rows.length, 'issue', 'issues')} listed.`}</span>

      {phase === 'empty' ? null : mode === 'graph' ? (
        <>
          <div className="blast-graph">
            <ReactFlowProvider>
              <Canvas view={graph} hidden={NO_HIDDEN} selected={sel} onSelect={setSel} historical={graph.historicalEdges} sourceId={sourceId} label="Blast radius graph. Use the List view for a text version." />
            </ReactFlowProvider>
          </div>
          <p className="legend-line meta"><span><i className="sw solid" />active dependency</span><span><i className="sw hist" />historical dependency</span><span>Only the listed issues are drawn. No further dependencies are implied.</span></p>
          <Evidence v={v} focus={focus} onClear={() => setSel(null)} onOpen={onOpen} />
        </>
      ) : (
        <div className="blast-body">
          <Evidence v={v} focus={focus} onClear={() => setSel(null)} onOpen={onOpen} />
          <section className="panel" aria-labelledby="blast-issues">
            <h2 id="blast-issues">Listed issues ({rows.length})</h2>
            <ul className="issues">{rows.map((r) => <Issue key={r.key} r={r} sel={sel} onSelect={setSel} onOpen={onOpen} />)}</ul>
          </section>
        </div>
      )}
    </>
  );
}

export function Blast(p: Props) {
  const s = p.state;
  const ref = useRef<HTMLElement>(null);
  // Focus lands on the new content: the heading, once for each request.
  useEffect(() => { ref.current?.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true }); }, [s.phase]);
  const e = s.phase === 'error' ? blastError(s.error) : null;
  return (
    <section className="blast" ref={ref} aria-labelledby="blast-title" aria-busy={s.phase === 'loading'}>
      {s.phase === 'loading' ? (
        <>
          <header className="blast-head"><div><h2 id="blast-title" tabIndex={-1}>Blast radius</h2><p className="muted">Reading the section as you…</p></div><button type="button" className="btn" onClick={p.onBack}>Back to graph</button></header>
          <p className="disclosure" role="note"><Icon name="search" size={16} />{BLAST_DISCLOSURE}</p>
          <p className="sr-only" role="status">Loading the blast radius preview.</p>
          <Skeleton rows={3} />
        </>
      ) : null}
      {e ? (
        <>
          <header className="blast-head"><div><h2 id="blast-title" tabIndex={-1}>Blast radius</h2></div><button type="button" className="btn" onClick={p.onBack}>Back to graph</button></header>
          <div className="problem" role="alert">
            <Icon name="warning" size={18} />
            <div><strong>{e.title}</strong><p>{e.text}</p></div>
            {e.retry ? <button type="button" className="btn" onClick={p.onRetry}>Try again</button> : null}
          </div>
        </>
      ) : null}
      {s.phase === 'ready' ? <Ready {...p} s={s} /> : null}
    </section>
  );
}
