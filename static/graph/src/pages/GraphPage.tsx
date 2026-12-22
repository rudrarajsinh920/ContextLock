// Dependency graph Frame. One request per focus; the resolver authorizes it every time. Nothing here writes.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import type { GraphFocus, SourceNode } from '../../../../src/contract/graph';
import { blastKey, blastReducer, blastRequestOf, IDLE } from '../../../../src/ui/blast-model';
import { graphError, listModel, statusCounts, STATUS_MARK, STATUS_ORDER, visible, isSource, type StatusKey } from '../../../../src/ui/graph-model';
import { loadBlast, loadChoices, loadGraph, openPath, type IssueChoice } from '../api';
import { Blast } from '../Blast';
import { Canvas, type Data } from '../Canvas';
import { Inspector } from '../Inspector';
import { PageHead } from './Home';

const ISSUE_KEY = /^[A-Z][A-Z0-9_]{1,9}-\d{1,9}$/;

function ListView({ vis, selected, onSelect }: { vis: ReturnType<typeof visible>; selected: string | null; onSelect: (id: string) => void }) {
  const groups = listModel(vis);
  if (!groups.length) return <p className="meta pad">Nothing to list.</p>;
  return (
    <div className="list pad">
      {groups.map((g) => (
        <section key={g.id} aria-labelledby={`g-${g.id}`}>
          <h2 id={`g-${g.id}`}>{g.heading}</h2>
          <ul>
            {g.rows.map((r) => (
              <li key={r.id}>
                <button type="button" className={`row${selected === r.id ? ' selected' : ''}`} aria-pressed={selected === r.id} onClick={() => onSelect(r.id)}>
                  <span className="strong">{r.label}</span><span className="meta">{r.detail}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

export function GraphPage() {
  const [choices, setChoices] = useState<IssueChoice[]>([]);
  const [focus, setFocus] = useState<GraphFocus | null>(null);
  const [view, setView] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [hidden, setHidden] = useState<Set<StatusKey>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const [mode, setMode] = useState<'graph' | 'list'>(() => (typeof window !== 'undefined' && window.innerWidth < 640 ? 'list' : 'graph')); // a graph on a phone-width frame is unreadable
  const [typed, setTyped] = useState('');
  const ticket = useRef(0);
  const [blast, dispatch] = useReducer(blastReducer, IDLE);
  const blastTicket = useRef(0);

  useEffect(() => {
    void loadChoices().then((c) => { setChoices(c); const first = c[0]; setFocus((f) => f ?? (first ? { issueKey: first.key } : null)); });
  }, []);

  const load = useCallback(async (f: GraphFocus) => {
    const mine = ++ticket.current; // a slow answer for an earlier focus must not replace the current one
    setLoading(true); setError(null); setView(null);
    const r = await loadGraph(f);
    if (mine !== ticket.current) return;
    setLoading(false); setSelected(null);
    if (r.ok) setView(r.value); else { setView(null); setError(r.error === 'bad-request' ? 'request-rejected' : r.error); }
  }, []);
  useEffect(() => { if (focus) void load(focus); }, [focus, load]);

  // Blast Radius is a mode of this page. The graph's own state (focus, view, selection, filters) stays where it is, so going back
  // is exactly where the person was. A newer start makes every older answer irrelevant (see blastReducer), and nothing is stored.
  const startBlast = useCallback(async (request: NonNullable<ReturnType<typeof blastRequestOf>>) => {
    const mine = ++blastTicket.current;
    dispatch({ type: 'start', ticket: mine, request });
    const reply = await loadBlast(request);
    dispatch({ type: 'result', ticket: mine, reply });
  }, []);
  const openBlast = useCallback((n: SourceNode) => {
    const request = blastRequestOf(n);
    if (!request) return;
    void startBlast(request);
  }, [startBlast]);
  const closeBlast = useCallback(() => {
    ++blastTicket.current; dispatch({ type: 'close' });
    requestAnimationFrame(() => (['.inspector button', '.canvas', '.seg button'].map((q) => document.querySelector<HTMLElement>(q)).find(Boolean))?.focus());
  }, []);
  // Another issue or page replaces the graph, so a preview of a source in the old one must not stay open.
  useEffect(() => { ++blastTicket.current; dispatch({ type: 'close' }); }, [focus]);
  const blastSource = useMemo(() => {
    if (blast.phase === 'idle' || !view) return null;
    const key = blastKey(blast.request);
    return view.nodes.find((n) => isSource(n) && blastRequestOf(n) !== null && blastKey(blastRequestOf(n)!) === key)?.id ?? (blast.request.occurrence > 1 ? `s#${blast.request.occurrence}:` : `s:`) + `${blast.request.pageId}:${blast.request.sectionKey}`;
  }, [blast, view]);

  const vis = useMemo(() => (view ? visible(view, hidden) : null), [view, hidden]);
  const counts = useMemo(() => (view ? statusCounts(view) : null), [view]);
  const node = view?.nodes.find((n) => n.id === selected);
  const submit = () => { const k = typed.trim().toUpperCase(); if (ISSUE_KEY.test(k)) setFocus({ issueKey: k }); else { ++ticket.current; setLoading(false); setView(null); setError('bad-request'); } };
  const toggle = (s: StatusKey) => setHidden((h) => { const n = new Set(h); if (n.has(s)) n.delete(s); else n.add(s); return n; });
  const where = focus ? ('issueKey' in focus ? focus.issueKey : `page ${focus.pageId}`) : '';

  return (
    <section className="page graph-page">
      <PageHead title="Dependency graph" sub="An issue, the assumptions it depends on, and the Confluence sections behind them." />
      {blast.phase !== 'idle' ? <Blast key={blast.ticket} state={blast} sourceId={blastSource ?? ''} onBack={closeBlast} onRetry={() => void startBlast(blast.request)} onOpen={(p) => void openPath(p)} /> : null}
      {blast.phase === 'idle' ? <>
      <header className="bar">
        <div className="field">
          <label htmlFor="pick">Issue</label>
          <select id="pick" value={focus && 'issueKey' in focus ? focus.issueKey : ''} onChange={(e) => { if (e.target.value) setFocus({ issueKey: e.target.value }); }}>
            <option value="">{focus && 'pageId' in focus ? `Page ${focus.pageId}` : 'Choose an issue'}</option>
            {choices.map((c) => <option key={c.key} value={c.key}>{`${c.key} · ${c.summary}`.slice(0, 80)}</option>)}
          </select>
        </div>
        <form className="field" onSubmit={(e) => { e.preventDefault(); submit(); }}>
          <label htmlFor="key">Issue key</label>
          <input id="key" value={typed} placeholder="PAY-123" maxLength={20} onChange={(e) => setTyped(e.target.value)} />
          <button type="submit" className="btn">Show</button>
        </form>
        <div className="seg" role="group" aria-label="View">
          <button type="button" aria-pressed={mode === 'graph'} onClick={() => setMode('graph')}>Graph</button>
          <button type="button" aria-pressed={mode === 'list'} onClick={() => setMode('list')}>List</button>
        </div>
      </header>

      {counts ? (
        <div className="chips" role="group" aria-label="Filter assumptions by status">
          {STATUS_ORDER.map((s) => (
            <button key={s} type="button" className={`chip tone-${STATUS_MARK[s].tone}`} aria-pressed={!hidden.has(s)} disabled={counts[s] === 0 && !hidden.has(s)} onClick={() => toggle(s)}>
              <span aria-hidden="true">{STATUS_MARK[s].glyph}</span>{STATUS_MARK[s].label}<span className="count">{counts[s]}</span>
            </button>
          ))}
          {hidden.size ? <button type="button" className="btn" onClick={() => setHidden(new Set())}>Show all</button> : null}
          {focus && 'pageId' in focus ? <button type="button" className="btn" onClick={() => setFocus(choices[0] ? { issueKey: choices[0].key } : null)}>Back to issues</button> : null}
          <span className="meta grow" aria-live="polite">{vis ? `${vis.nodes.length} of ${view!.nodes.length} nodes` : ''}</span>
        </div>
      ) : null}

      {view?.truncated || view?.incomplete ? (
        <div className="notice" role="status">{view.truncated ? 'This graph is limited to the first 100 nodes and some related issues. ' : ''}{view.incomplete ? 'Part of the answer is missing: a read did not finish in time or did not respond. ' : ''}What is shown is real; what is missing is not implied to be safe.</div>
      ) : null}

      <main className="main">
        <section className="stage" aria-label={`Graph for ${where}`} aria-busy={loading}>
          <div className="stage-main">
          <div className="stage-body">
          {loading && !view ? <p className="meta pad">Loading graph…</p> : null}
          {error ? (() => { const e = graphError(error); return <div className="empty" role="alert"><h2>{e.title}</h2><p>{e.text}</p></div>; })() : null}
          {!error && !view && !loading && !focus ? <div className="empty"><h2>Choose an issue</h2><p>Pick an issue to see the Confluence sections its assumptions depend on, and which other issues depend on them.</p></div> : null}
          {view && vis && mode === 'graph' ? <ReactFlowProvider><Canvas view={view} hidden={hidden} selected={selected} onSelect={setSelected} /></ReactFlowProvider> : null}
          {view && vis && mode === 'list' ? <ListView vis={vis} selected={selected} onSelect={setSelected} /> : null}
          </div>
          {node ? <Inspector node={node} onClose={() => { setSelected(null); document.querySelector<HTMLElement>('.canvas, .seg button')?.focus(); }} view={view ?? { nodes: [], edges: [] }} now={view ? Date.parse(view.generatedAt) : 0} onOpen={(p) => void openPath(p)}
          onFocusIssue={(k) => setFocus({ issueKey: k })} onFocusSource={(id) => setFocus({ pageId: id })} onBlast={openBlast} /> : null}
          </div>
          {view && vis ? <Legend graph={mode === 'graph'} /> : null}
        </section>

      </main>
      </> : null}
    </section>
  );
}

function Legend({ graph }: { graph: boolean }) {
  return (
    <div className="legend">
      {graph ? <><span aria-hidden="true"><i className="sw solid" />depends on</span><span aria-hidden="true"><i className="sw dashed" />superseded by</span><span aria-hidden="true"><i className="sw dotted" />also depends on this section</span></> : null}
      <span className="grow">Other issues are limited to those you can see, and the lookup is bounded, so the list may not be exhaustive.</span>
    </div>
  );
}

