// Pieces shared by Home, Dashboard and the Graph page. Presentation only: wording and ordering come from the tested pure modules.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { HomeView } from '../../../src/contract/dashboard';
import type { ContractStatus } from '../../../src/contract/model';
import { homeError, incompleteLines, issueHref } from '../../../src/ui/home-model';
import { STATUS } from '../../../src/ui/view-model';
import { loadHome, openPath } from './api';
import { Icon, type IconName } from './icons';

type Status = Exclude<ContractStatus, 'empty'>;

export const STATUS_ICON: Record<Status, IconName> = {
  current: 'checkCircle', 'needs-revalidation': 'warning', invalidated: 'square', unverifiable: 'help', 'source-deleted': 'trash', resolved: 'check',
};

/** A status in words, colour and shape together, so colour is never the only signal. */
export function StatusChip({ status }: { status: ContractStatus }) {
  const s = STATUS[status];
  return <span className={`schip tone-${s.appearance}`}>{status !== 'empty' ? <Icon name={STATUS_ICON[status]} size={12} /> : null}{s.label}</span>;
}

export function IssueLink({ k }: { k: string }) {
  const href = issueHref(k);
  if (!href) return <span className="mono strong">{k}</span>;
  return <button type="button" className="link mono" onClick={() => void openPath(href)}>{k}</button>;
}

export function Problem({ code, onRetry, label = 'Try again' }: { code: string; onRetry: () => void; label?: string }) {
  const e = homeError(code);
  return (
    <div className="problem" role="alert">
      <Icon name="warning" size={18} />
      <div><strong>{e.title}</strong><p>{e.text}</p></div>
      <button type="button" className="btn" onClick={onRetry}>{label}</button>
    </div>
  );
}

/** Says out loud that the numbers are not the whole picture. Shown above them, never as a footnote. */
export function Incomplete({ reasons, title = 'Incomplete scan' }: { reasons: readonly string[]; title?: string }) {
  const lines = incompleteLines(reasons as never);
  if (!lines.length) return null;
  return (
    <div className="notice" role="status">
      <strong>{title}</strong>
      {lines.map((l) => <p key={l}>{l}</p>)}
    </div>
  );
}

export function Empty({ icon, title, children }: { icon: IconName; title: string; children?: ReactNode }) {
  return (
    <div className="empty-state">
      <span className="empty-icon"><Icon name={icon} size={22} /></span>
      <strong>{title}</strong>
      {children ? <p>{children}</p> : null}
    </div>
  );
}

export function Skeleton({ rows = 4 }: { rows?: number }) {
  return <div className="skeleton" role="status" aria-label="Loading">{Array.from({ length: rows }, (_, i) => <span key={i} />)}</div>;
}

/**
 * One Home scan feeds Home and the Dashboard's overview and filter choices. A refresh that is already running is not started
 * twice, and switching pages never rescans: the scan is the expensive read.
 */
export function useHome() {
  const [home, setHome] = useState<Omit<HomeView, 'ok'> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const inFlight = useRef(false);
  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setLoading(true); setError(null);
    try {
      const r = await loadHome();
      if (r.ok) setHome(r.value); else { setHome(null); setError(r.error); }
    } finally {
      inFlight.current = false; setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  return { home, error, loading, reload: load };
}
export type HomeState = ReturnType<typeof useHome>;
