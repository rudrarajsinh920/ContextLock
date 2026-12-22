// Evidence inspector. Shows only what getGraph returned for the selected node, which is already redacted for this viewer.
import type { ExcerptDiff } from '../../../src/contract/model';
import type { AssumptionNode, GraphEdge, GraphNode, GraphView, HistoryItem, SourceNode } from '../../../src/contract/graph';
import { confluenceHref, isAssumption, isIssue, isSource, jiraHref, sourceTitle, sourceVersionLine, statusKey, statusLabel, STATUS_MARK, versionLine } from '../../../src/ui/graph-model';
import { blastRequestOf } from '../../../src/ui/blast-model';
import { absoluteTime, ACTION_TEXT, REASON_TEXT, relativeTime, UNVERIFIABLE_TEXT } from '../../../src/ui/view-model';

interface Props {
  node: GraphNode | undefined;
  view: Pick<GraphView, 'nodes' | 'edges'>;
  now: number;
  onOpen: (path: string) => void;
  onClose: () => void;
  onFocusIssue: (key: string) => void;
  onFocusSource: (pageId: string) => void;
  /** Opens the Blast Radius preview for a readable source. */
  onBlast?: (n: SourceNode) => void;
}

const Fact = ({ k, v }: { k: string; v: string | undefined | null }) => (v ? <><dt>{k}</dt><dd>{v}</dd></> : null);
const Link = ({ label, path, onOpen }: { label: string; path: string | null; onOpen: (p: string) => void }) => (path ? <button type="button" className="btn" onClick={() => onOpen(path)}>{label}</button> : null);
const who = (a: string) => (a === 'system' ? 'ContextLock' : `account ${a.slice(0, 12)}`);

/** The stored excerpt comparison: deleted text struck, inserted text marked. Also used by the Blast Radius evidence panel. */
export function DiffText({ diff }: { diff: ExcerptDiff }) {
  return (
    <p className="diff">
      {diff.ops.map((o, i) => (o.op === 'equal' ? <span key={i}>{o.text}</span> : o.op === 'insert' ? <ins key={i}>{o.text}</ins> : <del key={i}>{o.text}</del>))}
      {diff.truncated ? <span className="meta"> … the change may continue past what is shown.</span> : null}
    </p>
  );
}

function Diff({ a }: { a: AssumptionNode }) {
  const p = a.pending;
  if (!p) return null;
  return (
    <section aria-label="Requirement change">
      <h3>Requirement change</h3>
      <p>{REASON_TEXT[p.reason]} Observed in v{p.observedVersion}.</p>
      {p.diff ? <DiffText diff={p.diff} /> : <p className="meta">No excerpt comparison is available for this change.</p>}
      {p.suggestion ? <p className="meta">The matching section is only a suggestion. A person must confirm it.</p> : null}
    </section>
  );
}

function History({ items }: { items: HistoryItem[] }) {
  if (!items.length) return null;
  return (
    <section aria-label="History">
      <h3>History</h3>
      <ol className="history">
        {items.map((h) => (
          <li key={h.id}>
            <span className="strong">{ACTION_TEXT[h.action]}</span>
            <span className="meta"> · {who(h.actor)} · <time dateTime={h.at} title={absoluteTime(h.at) ?? ''}>{relativeTime(h.at, Date.now()) ?? h.at}</time></span>
            {h.reason ? <div className="reason">{h.reason}</div> : null}
          </li>
        ))}
      </ol>
    </section>
  );
}

function AssumptionInspector({ n, view, now, onOpen, onFocusSource, onBlast }: { n: AssumptionNode } & Omit<Props, 'node' | 'onFocusIssue' | 'onClose'>) {
  const byId = new Map(view.nodes.map((x) => [x.id, x]));
  const dep = view.edges.find((e: GraphEdge) => e.kind === 'depends' && e.from === n.id);
  const src = dep ? byId.get(dep.to) : undefined;
  const sup = view.edges.find((e) => e.kind === 'supersedes' && e.from === n.id);
  const replacement = sup ? byId.get(sup.to) : undefined;
  const replaced = view.edges.filter((e) => e.kind === 'supersedes' && e.to === n.id).map((e) => byId.get(e.from)).filter((x): x is AssumptionNode => !!x && isAssumption(x));
  const decision = n.history.find((h) => h.action === 'revalidated' || h.action === 'invalidated');
  const k = statusKey(n);
  return (
    <>
      <p className="statement">{n.text}</p>
      <p><span className={`pill tone-${STATUS_MARK[k].tone}`}><span aria-hidden="true">{STATUS_MARK[k].glyph}</span>{statusLabel(n)}</span></p>
      <dl>
        <Fact k="Pinned source version" v={n.pinnedVersion !== undefined ? `v${n.pinnedVersion}` : undefined} />
        <Fact k="Latest observed version" v={n.observedVersion !== undefined ? `v${n.observedVersion}` : undefined} />
        <Fact k="Versions" v={versionLine(n)} />
        <Fact k="Source freshness" v={n.checkedAt ? `Checked ${relativeTime(n.checkedAt, now) ?? ''} (${absoluteTime(n.checkedAt) ?? ''})` : undefined} />
        <Fact k="Why unverifiable" v={n.unverifiableReason ? UNVERIFIABLE_TEXT[n.unverifiableReason] : undefined} />
        <Fact k="Follow-up" v={n.followUpIssueKey} />
      </dl>
      <Diff a={n} />
      <section aria-label="Human review decision">
        <h3>Human review decision</h3>
        {decision
          ? <p>{ACTION_TEXT[decision.action]} · {who(decision.actor)} · <time dateTime={decision.at}>{absoluteTime(decision.at) ?? decision.at}</time>{decision.reason ? <span className="reason">{decision.reason}</span> : null}</p>
          : <p className="meta">No one has confirmed or invalidated this assumption yet.</p>}
      </section>
      <section aria-label="Supersession">
        <h3>Supersession</h3>
        {n.resolution
          ? <p>{n.resolution.kind === 'superseded' ? 'Superseded' : 'Retired'} on {absoluteTime(n.resolution.at) ?? n.resolution.at}.{replacement && isAssumption(replacement) ? <> Replaced by “{replacement.text}”.</> : null}</p>
          : <p className="meta">Not superseded.</p>}
        {replaced.map((r) => <p key={r.id} className="meta">Replaces “{r.text}”.</p>)}
      </section>
      <History items={n.history} />
      <div className="actions">
        <Link label={`Open ${n.issueKey} in Jira`} path={jiraHref(n.issueKey)} onOpen={onOpen} />
        {src && isSource(src) && onBlast && blastRequestOf(src) ? <button type="button" className="btn" onClick={() => onBlast(src)}>View blast radius</button> : null}
        {src && isSource(src) ? <Link label="Open Confluence page" path={confluenceHref(src.pageId)} onOpen={onOpen} /> : null}
        {src && isSource(src) ? <button type="button" className="btn" onClick={() => onFocusSource(src.pageId)}>Graph this source</button> : null}
      </div>
    </>
  );
}

function SourceInspector({ n, view, onOpen, onFocusSource, onBlast }: { n: SourceNode } & Pick<Props, 'view' | 'onOpen' | 'onFocusSource' | 'onBlast'>) {
  const users = view.edges.filter((e) => e.kind === 'depends' && e.to === n.id).length;
  const others = view.edges.filter((e) => e.kind === 'affects' && e.from === n.id).length;
  return (
    <>
      <p className="statement">{sourceTitle(n)}</p>
      <dl>
        <Fact k="Confluence page" v={n.pageTitle ? `${n.pageTitle} (${n.pageId})` : n.pageId} />
        <Fact k="Versions" v={sourceVersionLine(n)} />
        <Fact k="Last source check" v={n.checkedAt ? absoluteTime(n.checkedAt) : 'Never checked'} />
        <Fact k="Assumptions shown on it" v={String(users)} />
        <Fact k="Other issues on this section" v={others ? String(others) : undefined} />
      </dl>
      {n.excerpt ? <section aria-label="Pinned excerpt"><h3>Pinned excerpt</h3><p className="excerpt">{n.excerpt}</p></section> : null}
      <div className="actions">
        {onBlast && blastRequestOf(n) ? <button type="button" className="btn primary" onClick={() => onBlast(n)}>View blast radius</button> : null}
        <Link label="Open Confluence page" path={confluenceHref(n.pageId)} onOpen={onOpen} />
        <button type="button" className="btn" onClick={() => onFocusSource(n.pageId)}>Graph this source</button>
      </div>
    </>
  );
}

export function Inspector(p: Props) {
  const n = p.node;
  return (
    <aside className="inspector" aria-label="Evidence inspector" aria-live="polite">
      {!n ? <p className="meta">Select a node to see its evidence.</p> : (
        <>
          <div className="inspector-head"><button type="button" className="btn" aria-label="Close evidence inspector" onClick={p.onClose}>Close</button></div>
          <h2>{n.kind === 'assumption' ? 'Assumption' : n.kind === 'source' ? 'Confluence section' : n.kind === 'issue' ? n.key : 'Restricted source'}</h2>
          {isAssumption(n) ? <AssumptionInspector n={n} view={p.view} now={p.now} onOpen={p.onOpen} onFocusSource={p.onFocusSource} {...(p.onBlast ? { onBlast: p.onBlast } : {})} /> : null}
          {isSource(n) ? <SourceInspector n={n} view={p.view} onOpen={p.onOpen} onFocusSource={p.onFocusSource} {...(p.onBlast ? { onBlast: p.onBlast } : {})} /> : null}
          {isIssue(n) ? (
            <>
              <p className="statement">{n.summary || 'No summary'}</p>
              <dl><Fact k="Jira status" v={n.jiraStatus} /><Fact k="Project" v={n.project} />{n.contract ? <Fact k="Context status" v={STATUS_MARK[n.contract].label} /> : null}</dl>
              <div className="actions">
                <Link label={`Open ${n.key} in Jira`} path={jiraHref(n.key)} onOpen={p.onOpen} />
                {!n.focus ? <button type="button" className="btn" onClick={() => p.onFocusIssue(n.key)}>Graph this issue</button> : null}
              </div>
            </>
          ) : null}
          {n.kind === 'hidden' ? <p>You cannot read the page this assumption depends on, so ContextLock shows nothing about it. Other dependencies are not displayed.</p> : null}
        </>
      )}
    </aside>
  );
}
