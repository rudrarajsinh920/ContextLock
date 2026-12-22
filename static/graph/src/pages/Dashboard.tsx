// Dashboard: the issues the viewer can browse, filterable, most urgent first. Authorization, scanning and paging are the backend's
// (getDashboard); this page keeps only the stale-reply protection, the debounce and the merge of result windows.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { IssueRow } from '../../../../src/contract/dashboard';
import {
  FILTER_OPTIONS, filterError, filtersActive, filterSummary, freshnessLabel, latestOnly, mergeRows, metrics, NO_FILTERS, payloadOf, type StatusFilter, type UiFilters,
} from '../../../../src/ui/home-model';
import { loadDashboard } from '../api';
import { Icon } from '../icons';
import { Empty, Incomplete, IssueLink, Problem, Skeleton, StatusChip, STATUS_ICON, type HomeState } from '../parts';
import { PageHead } from './Home';

/** The value after it has stopped changing for `ms`. Typing a key does not start a request per keystroke. */
function useDebounced(value: string, ms: number): string {
  const [v, setV] = useState(value);
  useEffect(() => { const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return v;
}

const FRESH = { fresh: ['Fresh', 'success'], stale: ['Overdue', 'warning'], unknown: ['Unknown', 'neutral'] } as const;

function Table({ rows, now }: { rows: IssueRow[]; now: number }) {
  return (
    <div className="table-wrap">
      <table className="table">
        <caption className="sr-only">Issues</caption>
        <thead>
          <tr><th scope="col">Issue</th><th scope="col">Context status</th><th scope="col">Jira status</th><th scope="col" className="num">Assumptions</th><th scope="col">Source freshness</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const [label, tone] = FRESH[r.freshness];
            return (
              <tr key={r.issueId}>
                <td><div className="cell-issue"><IssueLink k={r.key} /><span className="clip">{r.summary || 'No summary'}</span></div></td>
                <td><StatusChip status={r.contract} /></td>
                <td><span className="jira-status">{r.jiraStatus || 'No status'}</span></td>
                <td className="num">{r.active}{r.attention > 0 ? <span className="attn">{` · ${r.attention} need attention`}</span> : null}</td>
                <td><span className={`schip tone-${tone}`}>{label}</span><span className="muted fresh-text">{freshnessLabel(r, now)}</span></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function Dashboard({ h, filters, setFilters }: { h: HomeState; filters: UiFilters; setFilters: (f: UiFilters) => void }) {
  const { home } = h;
  const [rows, setRows] = useState<IssueRow[]>([]);
  const [reasons, setReasons] = useState<string[]>([]);
  const [next, setNext] = useState<string | undefined>();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const ticket = useRef(latestOnly());
  const retryCursor = useRef<string | undefined>(undefined);

  const key = useDebounced(filters.key, 400);
  const applied: UiFilters = { ...filters, key };
  const invalid = filterError(applied);
  const body = useMemo(() => JSON.stringify(payloadOf(applied)), [filters.status, filters.project, filters.jiraStatus, filters.stale, key]); // eslint-disable-line react-hooks/exhaustive-deps

  const load = useCallback(async (cursor?: string) => {
    const mine = ticket.current.next(); // a slow reply for an old filter must not overwrite a newer one
    retryCursor.current = cursor;
    setBusy(true); setError(null);
    const r = await loadDashboard({ ...(JSON.parse(body) as Record<string, unknown>), ...(cursor ? { cursor } : {}) });
    if (!ticket.current.isCurrent(mine)) return;
    setBusy(false); setLoaded(true); setNow(Date.now());
    if (!r.ok) { setError(r.error); return; }
    setRows((old) => (cursor ? mergeRows(old, r.value.rows) : r.value.rows));
    setReasons((old) => [...new Set([...(cursor ? old : []), ...r.value.incomplete])]);
    setNext(r.value.nextCursor);
  }, [body]);

  // New filters start a new result window. If the input is invalid, no request goes out and the old window is dropped.
  useEffect(() => {
    setRows([]); setNext(undefined); setReasons([]);
    if (filterError(applied)) { ticket.current.next(); setError(null); setBusy(false); setLoaded(true); return; }
    void load();
  }, [load]); // eslint-disable-line react-hooks/exhaustive-deps

  // "/" jumps to search, unless the person is already typing in a field.
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || t?.closest('input, select, textarea, [contenteditable]')) return;
      e.preventDefault(); searchRef.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const set = (patch: Partial<UiFilters>) => setFilters({ ...filters, ...patch });
  const projects = home?.complete ? home.facets.projects : [];
  const statuses = home?.facets.statuses ?? [];
  const lookup = key.trim() !== '';
  const tiles = home ? metrics(home).filter((m) => m.filter) : [];

  return (
    <section className="page">
      <PageHead title="Project dashboard" sub="Monitor issue context, assumptions and source health across the projects you can browse."
        right={home ? <button type="button" className="btn" disabled={h.loading} onClick={() => void h.reload()}><Icon name="refresh" size={14} />{h.loading ? 'Refreshing' : 'Refresh'}</button> : null} />
      {h.error ? <Problem code={h.error} onRetry={() => void h.reload()} label="Reload overview" /> : null}
      {home ? <Incomplete reasons={home.incomplete} title="The overview is incomplete" /> : null}

      {tiles.length ? (
        <div className="kpis" role="group" aria-label="Filter by context status">
          {tiles.map((m) => (
            <button key={m.id} type="button" className={`kpi tone-${m.appearance}`} aria-pressed={filters.status === m.filter} title={m.hint}
              onClick={() => set({ status: filters.status === m.filter ? '' : (m.filter as StatusFilter) })}>
              <span className="kpi-icon"><Icon name={STATUS_ICON[m.filter!]} size={14} /></span>
              <strong>{m.value}</strong><span>{m.label}</span>
            </button>
          ))}
        </div>
      ) : null}

      <div className="toolbar" role="search">
        <label className="search">
          <Icon name="search" size={14} /><span className="sr-only">Issue key</span>
          <input ref={searchRef} value={filters.key} placeholder="Find an issue key, e.g. PAY-123" onKeyDown={(e) => { if (e.key === 'Escape' && filters.key) { e.preventDefault(); set({ key: '' }); } }} aria-invalid={invalid?.startsWith('Enter') ?? false} onChange={(e) => set({ key: e.target.value.slice(0, 20) })} />
          <kbd aria-hidden="true">/</kbd>
        </label>
        <label className="sel"><span>Context status</span>
          <select value={filters.status} onChange={(e) => set({ status: e.target.value as UiFilters['status'] })}>
            {FILTER_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </label>
        <label className="sel"><span>Project</span>
          {projects.length
            ? <select value={filters.project} onChange={(e) => set({ project: e.target.value })}><option value="">All projects</option>{projects.map((p) => <option key={p} value={p}>{p}</option>)}</select>
            : <input value={filters.project} placeholder="Project key" aria-invalid={invalid?.startsWith('A project') ?? false} onChange={(e) => set({ project: e.target.value.toUpperCase().slice(0, 10) })} />}
        </label>
        <label className="sel"><span>Jira status</span>
          <select value={filters.jiraStatus} disabled={!statuses.length} onChange={(e) => set({ jiraStatus: e.target.value })}>
            <option value="">{statuses.length ? 'All Jira statuses' : 'Loading'}</option>{statuses.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </label>
        <label className="check"><input type="checkbox" checked={filters.stale} onChange={(e) => set({ stale: e.target.checked })} />Stale sources only</label>
        {filtersActive(filters) ? <button type="button" className="btn ghost" onClick={() => setFilters(NO_FILTERS)}><Icon name="close" size={12} />Reset</button> : null}
      </div>
      {invalid ? <p className="field-error" role="alert">{invalid}</p> : null}
      {filtersActive(filters) && !invalid ? <p className="muted">{filterSummary(filters)}</p> : null}

      <Incomplete reasons={reasons} />
      {error ? <Problem code={error} onRetry={() => void load(retryCursor.current)} /> : null}
      {!error && !loaded ? <Skeleton rows={6} /> : null}
      {!error && loaded && !rows.length && !busy && !invalid ? (
        <div className="card"><Empty icon="search" title="No issues match">{next ? 'More issues are still to be read. Load more to keep looking.' : lookup ? 'No issue you can browse has this key and these filters.' : 'No issue you can browse matches these filters.'}</Empty></div>
      ) : null}
      {rows.length ? (
        <div className="card flush">
          <p className="table-note muted">
            {lookup ? 'Found by issue key.' : `${rows.length} ${rows.length === 1 ? 'issue' : 'issues'} loaded, most urgent first${next ? '. More follow, and any more urgent ones are placed above' : ''}.`}
          </p>
          <Table rows={rows} now={now} />
          {next && !error ? <div className="table-foot"><button type="button" className="btn" disabled={busy} onClick={() => void load(next)}>{busy ? 'Loading' : 'Load more'}</button></div> : null}
        </div>
      ) : null}
    </section>
  );
}
