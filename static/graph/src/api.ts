// The only place the app talks to ContextLock. Every call is a resolver call, which authorizes it as the signed-in user; the app
// holds no secrets and decides nothing about access. Replies are { ok, value } | { ok: false, error } like every other resolver.
import type { GraphError, GraphFocus, GraphView } from '../../../src/contract/graph';
import type { DashboardView, HomeView } from '../../../src/contract/dashboard';
import type { BlastRequest } from '../../../src/contract/blast';
import type { BlastData, BlastReply } from '../../../src/ui/blast-model';

export type Reply<T> = { ok: true; value: T } | { ok: false; error: string };

export interface IssueChoice { key: string; summary: string; contract: string }

/** One resolver call. A thrown bridge error or an unexpected reply shape becomes a fixed error code, never a blank screen. */
export async function call<T>(name: string, payload: Record<string, unknown> = {}): Promise<Reply<T>> {
  try {
    const { invoke } = await import('@forge/bridge');
    const r: unknown = await invoke(name, payload);
    return typeof r === 'object' && r !== null && typeof (r as { ok?: unknown }).ok === 'boolean' ? (r as Reply<T>) : { ok: false, error: 'internal-error' };
  } catch {
    return { ok: false, error: 'transient' };
  }
}

const demo = import.meta.env.MODE === 'demo';

export async function loadHome(): Promise<Reply<Omit<HomeView, 'ok'>>> {
  if (demo) return (await import('./demo')).demoHome();
  return call<Omit<HomeView, 'ok'>>('getHome');
}

export async function loadDashboard(payload: Record<string, unknown>): Promise<Reply<Omit<DashboardView, 'ok'>>> {
  if (demo) return (await import('./demo')).demoDashboard(payload);
  return call<Omit<DashboardView, 'ok'>>('getDashboard', payload);
}

export async function loadGraph(focus: GraphFocus): Promise<Reply<Omit<GraphView, 'ok'>> | { ok: false; error: GraphError['error'] }> {
  if (demo) return (await import('./demo')).demoGraph(focus);
  return call<Omit<GraphView, 'ok'>>('getGraph', { ...focus });
}

/** One section's blast radius. The request is the exact identity of a source node; the resolver authorizes the page and every issue each time. */
export async function loadBlast(request: BlastRequest): Promise<BlastReply> {
  if (demo) return (await import('./demo')).demoBlast(request);
  return call<BlastData>('getBlastRadius', { ...request });
}

/** Issues to pick from: the first window the Dashboard returns, most urgent first. Same authorization as the Dashboard. */
export async function loadChoices(): Promise<IssueChoice[]> {
  const r = await loadDashboard({});
  return r.ok ? r.value.rows.map((x) => ({ key: x.key, summary: x.summary, contract: x.contract })) : [];
}

/** Opens a Jira or Confluence path. Inside Forge only; outside it there is nowhere to go. */
export async function openPath(path: string): Promise<void> {
  if (demo) return;
  const { router } = await import('@forge/bridge');
  await router.open(path);
}

/** Enables Atlassian theme tokens. A no-op outside Forge. */
export async function enableTheme(): Promise<void> {
  if (demo) return;
  try { const { view } = await import('@forge/bridge'); await view.theme.enable(); } catch { /* outside Forge */ }
}
