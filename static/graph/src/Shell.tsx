// One app, three pages. Navigation is client-side and kept in the URL hash, so reload and the browser back button work. There is
// deliberately no ContextLock heading here: Jira shows the app name, and each page names itself.
import { useEffect, useRef, useState } from 'react';
import { NO_FILTERS, type StatusFilter, type UiFilters } from '../../../src/ui/home-model';
import { enableTheme } from './api';
import { Icon, type IconName } from './icons';
import { Dashboard } from './pages/Dashboard';
import { GraphPage } from './pages/GraphPage';
import { Home } from './pages/Home';
import { useHome } from './parts';

type Page = 'home' | 'dashboard' | 'graph';
const PAGES: { id: Page; label: string; icon: IconName }[] = [
  { id: 'home', label: 'Home', icon: 'home' }, { id: 'dashboard', label: 'Dashboard', icon: 'grid' }, { id: 'graph', label: 'Dependency graph', icon: 'graph' },
];
const fromHash = (): Page => { const h = location.hash.replace(/^#\/?/, ''); return h === 'dashboard' || h === 'graph' ? h : 'home'; };

export function Shell() {
  const [page, setPage] = useState<Page>(fromHash);
  const [filters, setFilters] = useState<UiFilters>(NO_FILTERS);
  const h = useHome();

  useEffect(() => {
    void enableTheme();
    // Local browser tests only: the demo build can force a theme. Forge never sets this attribute.
    if (import.meta.env.MODE === 'demo') {
      const t = new URLSearchParams(location.search).get('theme');
      if (t === 'dark' || t === 'light') document.documentElement.dataset['clTheme'] = t;
    }
    const onHash = () => setPage(fromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const main = useRef<HTMLElement>(null);
  // Each page starts at the top, and the page heading takes focus so keyboard and screen reader users land on the new content.
  const mounted = useRef(false);
  useEffect(() => {
    // Not on first load: that would put focus past the tab bar before the user has pressed anything.
    if (!mounted.current) { mounted.current = true; return; }
    window.scrollTo(0, 0);
    const h1 = main.current?.querySelector<HTMLElement>('h1');
    if (h1) { h1.tabIndex = -1; h1.focus({ preventScroll: true }); }
  }, [page]);

  const go = (p: Page) => { location.hash = `#/${p}`; setPage(p); };
  const openDashboard = (status?: StatusFilter) => { setFilters({ ...NO_FILTERS, ...(status ? { status } : {}) }); go('dashboard'); };

  return (
    <div className="shell">
      <nav className="nav" aria-label="ContextLock">
        {PAGES.map((p) => (
          <button key={p.id} type="button" className="nav-item" aria-current={page === p.id ? 'page' : undefined} onClick={() => go(p.id)}>
            <Icon name={p.icon} size={16} />{p.label}
          </button>
        ))}
      </nav>
      <main className="content" ref={main}>
        {page === 'home' ? <Home h={h} openDashboard={openDashboard} /> : null}
        {page === 'dashboard' ? <Dashboard h={h} filters={filters} setFilters={setFilters} /> : null}
        {page === 'graph' ? <GraphPage /> : null}
      </main>
    </div>
  );
}
