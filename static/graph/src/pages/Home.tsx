// Home: context health at a glance, what needs attention, and what people decided. Every number is the backend's, already
// authorized; sources the viewer cannot read are counted as Unverifiable by the backend and the page says so.
import type { DecisionRow, IssueRow } from '../../../../src/contract/dashboard';
import { decisionLabel, freshnessLabel, healthPercent, metrics, type StatusFilter } from '../../../../src/ui/home-model';
import { absoluteTime, relativeTime } from '../../../../src/ui/view-model';
import { Icon } from '../icons';
import { Empty, Incomplete, IssueLink, Problem, Skeleton, StatusChip, STATUS_ICON, type HomeState } from '../parts';

function Ring({ value, total }: { value: number; total: number }) {
  const pct = healthPercent(value, total);
  const R = 52; const C = 2 * Math.PI * R;
  return (
    <div className="ring" role="img" aria-label={pct === null ? 'No monitored issues yet' : `${pct} percent of monitored issues have current context`}>
      <svg viewBox="0 0 128 128" width="128" height="128" aria-hidden="true">
        <circle cx="64" cy="64" r={R} className="ring-track" />
        {pct !== null && pct > 0 ? <circle cx="64" cy="64" r={R} className="ring-value" strokeDasharray={`${(C * pct) / 100} ${C}`} transform="rotate(-90 64 64)" /> : null}
      </svg>
      <div className="ring-text"><strong>{pct === null ? '–' : `${pct}%`}</strong><span>Context health</span></div>
    </div>
  );
}

const DECISION_ICON: Record<string, 'check' | 'warning' | 'clock'> = { 'revalidated': 'check', 'invalidated': 'warning' };

function Decision({ d, now }: { d: DecisionRow; now: number }) {
  const tone = d.action === 'invalidated' ? 'danger' : d.action === 'revalidated' ? 'success' : 'neutral';
  return (
    <li className="tl-item">
      <span className={`tl-dot tone-${tone}`}><Icon name={DECISION_ICON[d.action] ?? 'clock'} size={12} /></span>
      <div className="tl-body">
        <div className="tl-head">
          <strong>{decisionLabel(d.action)}</strong><IssueLink k={d.issueKey} /><span className="muted clip">{d.issueSummary}</span>
          <time className="muted tl-time" dateTime={d.at} title={absoluteTime(d.at) ?? ''}>{relativeTime(d.at, now) ?? ''}</time>
        </div>
        {d.text ? <p>{d.text}</p> : null}
        {d.reason ? <p className="muted">{`Reason: ${d.reason}`}</p> : null}
      </div>
    </li>
  );
}

function Attention({ rows, now }: { rows: IssueRow[]; now: number }) {
  return (
    <ul className="queue">
      {rows.map((r) => (
        <li key={r.issueId} className="queue-row">
          <div className="queue-main"><IssueLink k={r.key} /><span className="clip">{r.summary || 'No summary'}</span></div>
          <div className="queue-meta">
            <StatusChip status={r.contract} />
            <span className="muted">{r.attention > 0 ? `${r.attention} of ${r.active} need attention` : `${r.active} active`}</span>
            <span className="muted">{freshnessLabel(r, now)}</span>
          </div>
        </li>
      ))}
    </ul>
  );
}

export function Home({ h, openDashboard }: { h: HomeState; openDashboard: (s?: StatusFilter) => void }) {
  const { home, error, loading, reload } = h;
  if (error) return <section className="page"><PageHead /><Problem code={error} onRetry={() => void reload()} label="Reload" /></section>;
  if (!home) return <section className="page"><PageHead /><Skeleton rows={6} /></section>;
  const now = Date.parse(home.generatedAt);
  const sampled = home.incomplete.includes('decisions-sampled');
  const tiles = metrics(home).filter((m) => m.filter);
  const all = home.monitored > 0 && home.counts.current === home.monitored;

  return (
    <section className="page">
      <PageHead
        right={(
          <>
            <span className="muted">{`Updated ${relativeTime(home.generatedAt, now) ?? 'now'}`}</span>
            <button type="button" className="btn" disabled={loading} onClick={() => void reload()}><Icon name="refresh" size={14} />{loading ? 'Refreshing' : 'Refresh'}</button>
          </>
        )}
      />
      <Incomplete reasons={home.incomplete} />

      <div className="overview">
        <div className="card health">
          <Ring value={home.counts.current} total={home.monitored} />
          <div className="health-text">
            <p>{home.monitored > 0 ? `${home.counts.current} of ${home.monitored} monitored ${home.monitored === 1 ? 'issue has' : 'issues have'} current context` : 'No monitored issues yet'}</p>
            {all ? <span className="schip tone-success"><Icon name="check" size={12} />Context is up to date</span> : null}
            <small className="muted">Health is the share of monitored issues whose assumptions are all current. It does not say whether the work is correct.</small>
            <small className="muted">{`${home.issues} ${home.issues === 1 ? 'issue' : 'issues'} you can browse. ${home.complete ? 'Complete scan.' : 'Incomplete scan.'} Sources you cannot read count as Unverifiable.`}</small>
          </div>
        </div>
        <div className="tiles">
          {tiles.map((m) => (
            <button key={m.id} type="button" className={`tile tone-${m.appearance}${m.value > 0 ? '' : ' zero'}`} title={m.hint} onClick={() => openDashboard(m.filter!)}>
              <span className="tile-icon"><Icon name={STATUS_ICON[m.filter!]} size={16} /></span>
              <strong>{m.value}</strong><span>{m.label}</span>
            </button>
          ))}
        </div>
      </div>

      {home.issues === 0 ? (
        <div className="card"><Empty icon="inbox" title="No pinned assumptions to show">None of the issues you can browse has a ContextLock contract yet. Open an issue and pin the Confluence sections its work depends on.</Empty></div>
      ) : (
        <div className="split">
          <div className="card">
            <header className="card-head">
              <h2><Icon name="warning" size={16} />{`Issues requiring attention (${home.attentionTotal})`}</h2>
              {home.attentionTotal > home.attention.length ? <button type="button" className="link" onClick={() => openDashboard()}>{`See all ${home.attentionTotal}`}</button> : null}
            </header>
            {home.attention.length
              ? <Attention rows={home.attention} now={now} />
              : <Empty icon="checkCircle" title="Nothing needs attention">{home.complete ? 'The last source check found no change for any issue you can see, and each check is recent. This does not say the work is correct.' : 'Nothing in what was scanned. The scan was incomplete.'}</Empty>}
          </div>
          <div className="card">
            <header className="card-head">
              <h2><Icon name="layers" size={16} />Recent decisions</h2>
              {sampled ? <span className="schip tone-information">Sample</span> : null}
            </header>
            {sampled ? <p className="muted pad-x">Taken from a sample of your issues, not all of them. Open an issue to see its full history.</p> : null}
            {home.decisions.length
              ? <ul className="timeline">{home.decisions.map((d) => <Decision key={d.id} d={d} now={now} />)}</ul>
              : <Empty icon="clock" title="No decisions yet">No one has confirmed, invalidated or resolved an assumption on these issues yet.</Empty>}
          </div>
        </div>
      )}
    </section>
  );
}

export function PageHead({ right, title = 'Context health', sub = 'The live context state of your Jira work: assumptions, sources and changes.' }: { right?: React.ReactNode; title?: string; sub?: string }) {
  return (
    <header className="page-head">
      <div><h1>{title}</h1><p className="muted">{sub}</p></div>
      {right ? <div className="page-actions">{right}</div> : null}
    </header>
  );
}
