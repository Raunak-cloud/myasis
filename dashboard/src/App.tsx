import { Wordmark } from './components/Wordmark';
import {BoardBrand,EmployerSitesLabel} from './components/BoardBrand';
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Application } from './types';
import type { AttentionItem } from './components/AttentionPanel';
/**
 * Everything behind sign-in loads only once someone has signed in. A visitor
 * reading the landing page used to download the whole dashboard first.
 */
const RunPanel = lazy(() => import('./components/RunPanel').then((m) => ({ default: m.RunPanel })));
const ApplicationOverview = lazy(() => import('./components/ApplicationOverview').then((m) => ({ default: m.ApplicationOverview })));
const AttentionPanel = lazy(() => import('./components/AttentionPanel').then((m) => ({ default: m.AttentionPanel })));
const ApplicationsPanel = lazy(() => import('./components/ApplicationsPanel').then((m) => ({ default: m.ApplicationsPanel })));
const PreparedApplications = lazy(() => import('./components/PreparedApplications').then((m) => ({ default: m.PreparedApplications })));
const SetupPanel = lazy(() => import('./components/SetupPanel').then((m) => ({ default: m.SetupPanel })));
const JobsPanel = lazy(() => import('./components/JobIndexView').then((m) => ({ default: m.JobIndexView })));
const AdminPanel = lazy(() => import('./components/AdminPanel').then((m) => ({ default: m.AdminPanel })));
const PricingPanel = lazy(() => import('./components/PricingPanel').then((m) => ({ default: m.PricingPanel })));
const SupportPanel = lazy(() => import('./components/SupportPanel').then((m) => ({ default: m.SupportPanel })));
const MarketingAgent = lazy(() => import('./components/MarketingAgent').then((m) => ({ default: m.MarketingAgent })));
const PersonalRenewalOffer = lazy(() => import('./components/PersonalRenewalOffer').then((m) => ({ default: m.PersonalRenewalOffer })));
const LowMatchesDialog = lazy(() => import('./components/LowMatchesDialog').then((m) => ({ default: m.LowMatchesDialog })));
import { daysSince } from './format';
import { useAuth, wasSignedIn } from './components/SignIn';
import { Landing } from './components/Landing';
import { MascotLogo } from './components/MascotLogo';
import { applyTheme, loadThemePref, resolvedTheme, saveThemePref, type ThemePref } from './theme';
import { useEntitlements } from './entitlements';
import { BILLING_CHANGED, planName, shortDate, useBillingStatus } from './billing';
import { stopSimulation, useSimulation } from './simulation';
import { useBoardsStatus, visibleJobBoards } from './boards';
import { useRouteStatus } from './route';
import { JobBoardsDialog } from './components/JobBoardsDialog';
import { trackPage } from './analytics';
import { captureRedditClickId, initRedditPixel, trackRedditEvent } from './redditPixel';
import { initMetaPixel, trackMetaEvent } from './metaPixel';
import { useRunStatus } from './runStatus';

type Tab = 'overview' | 'run' | 'prepared' | 'attention' | 'applications' | 'pricing' | 'setup' | 'support' | 'admin' | 'jobs' | 'marketing';

const FOLLOW_UP_DAYS = 10;
const THEME_CYCLE: ThemePref[] = ['system', 'light', 'dark'];
const THEME_LABEL: Record<ThemePref, string> = { system: 'Auto', light: 'Light', dark: 'Dark' };

interface TodayStats {
  runs: number;
  reviewed: number;
  submitted: number;
}

const PAGE_COPY: Record<Tab, { title: string; description: string }> = {
  overview: { title: 'Overview', description: '' },
  marketing: { title: 'Marketing agent', description: 'Improve website health, organic content, AI visibility and measured results.' },
  run: {
    title: 'Apply for jobs',
    description: '',
  },
  attention: {
    title: 'Needs attention',
    description: 'Answer application questions that need information from you.',
  },
  prepared: {
    title: 'Prepared Applications',
    description: '',
  },
  applications: {
    title: 'Submitted Applications',
    description: 'Track what was sent and record employer responses.',
  },
  jobs: { title: 'Jobs', description: '' },
  admin: {
    title: 'Admin',
    description: 'Every account, every run, and the controls for them.',
  },
  pricing: {
    title: 'Plans & pricing',
    description: 'One payment. No subscription.',
  },
  setup: {
    title: 'Settings',
    description: 'Manage your profile, documents and job preferences.',
  },
  support: {
    title: 'Support',
    description: 'Get help with your account, applications, billing or a technical issue.',
  },
};

/** The tab a `?tab=` link names, if it names one. Tabs the account may not see are turned away below. */
function tabFromUrl(url: URL | Location): Tab | null {
  const requested = new URLSearchParams(url.search).get('tab');
  return requested && requested in PAGE_COPY ? requested as Tab : null;
}

export default function App() {
  const [tab, setTab] = useState<Tab>(() => tabFromUrl(window.location) ?? 'run');
  /**
   * `?tab=` links inside the app (notes, banners) switch tabs in place rather
   * than reloading the page; emails use the same links and land via the URL.
   */
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = (event.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!anchor || anchor.target === '_blank') return;
      const url = new URL(anchor.href, window.location.href);
      const next = url.origin === window.location.origin && url.pathname === '/' ? tabFromUrl(url) : null;
      if (!next) return;
      event.preventDefault();
      setTab(next);
      window.history.pushState({}, '', `/?tab=${next}`);
      window.scrollTo({ top: 0 });
    };
    const onPop = () => setTab(tabFromUrl(window.location) ?? 'run');
    document.addEventListener('click', onClick);
    window.addEventListener('popstate', onPop);
    return () => {
      document.removeEventListener('click', onClick);
      window.removeEventListener('popstate', onPop);
    };
  }, []);
  const [apps, setApps] = useState<Application[]>([]);
  const [attention, setAttention] = useState<AttentionItem[]>([]);
  const [appsLoading, setAppsLoading] = useState(true);
  const [attentionLoading, setAttentionLoading] = useState(true);
  const [appsError, setAppsError] = useState<string | null>(null);
  const [attentionError, setAttentionError] = useState<string | null>(null);
  const [preparedCount, setPreparedCount] = useState(0);
  const [loadedLastRunAt, setLastRunAt] = useState<string | null>(null);
  const [today, setToday] = useState<TodayStats>({ runs: 0, reviewed: 0, submitted: 0 });
  const [todayAvailable, setTodayAvailable] = useState(false);
  const [theme, setTheme] = useState<ThemePref>(() => loadThemePref());
  const [toast, setToast] = useState<string | null>(null);
  const { user, googleConfigured, loading: authLoading, signOut } = useAuth();
  const [dismissedNoticeFor, setDismissedNoticeFor] = useState<string | null>(null);
  const [openJobPreferences, setOpenJobPreferences] = useState(false);
  const entitlements = useEntitlements();
  const billing = useBillingStatus();
  const simulation = useSimulation();
  const boards = useBoardsStatus();
  const route = useRouteStatus();
  const [boardsOpen, setBoardsOpen] = useState(false);
  /** Operator pages are only offered to admins; their APIs enforce the same restriction. */
  const isAdmin = entitlements?.tier === 'admin';
  if (entitlements && !isAdmin && (tab === 'admin' || tab === 'jobs' || tab === 'marketing')) setTab('run');
  /** What is in front of the visitor: the landing page while signed out, otherwise the tab. */
  useEffect(() => {
    // A first-time visitor already has the landing page in front of them while
    // auth loads. Record it immediately so a quick bounce is still a visit.
    if (authLoading && wasSignedIn()) return;
    trackPage(user ? tab : 'landing', user?.id ?? null);
  }, [authLoading, user, tab]);

  /**
   * Reddit's pixel, and the sign-up that may have just happened. The server
   * reported it already and put its conversion id on the redirect, so the same
   * id goes out from here and Reddit keeps only one of the two. Stripped from
   * the URL immediately: a reload must not report the sign-up a second time.
   */
  useEffect(() => {
    // Preserve attribution for returning customers without tracking their
    // private dashboard (or the admin's customer list) as a landing visit.
    captureRedditClickId();
    initMetaPixel();
    const params = new URLSearchParams(window.location.search);
    const signup = params.get('rdt_signup');
    if (!signup) return;
    trackRedditEvent('SignUp', { conversionId: signup });
    trackMetaEvent('CompleteRegistration', {}, signup);
    params.delete('rdt_signup');
    const query = params.toString();
    window.history.replaceState({}, '', `${window.location.pathname}${query ? `?${query}` : ''}`);
  }, []);

  useEffect(() => {
    // A PageVisit is an ad landing, not every signed-in or admin app load.
    // Wait for auth so a returning session is never mistaken for a visitor.
    if (!authLoading && !user) initRedditPixel();
  }, [authLoading, user]);

  const loadRevision = useRef(0);
  const load = useCallback(async () => {
    const revision = ++loadRevision.current;
    const current = () => revision === loadRevision.current;
    const [, , lastRun, todayStats, prepared] = await Promise.all([
      fetch('/api/applications').then(async response => {
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (!Array.isArray(data)) throw new Error();
        if (current()) { setApps(data); setAppsError(null); }
      }).catch(() => {
        if (current()) setAppsError('Could not load your applications. Please try again.');
      }).finally(() => { if (current()) setAppsLoading(false); }),
      fetch('/api/attention').then(async response => {
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (!Array.isArray(data)) throw new Error();
        if (current()) { setAttention(data); setAttentionError(null); }
      }).catch(() => {
        if (current()) setAttentionError('Could not check which jobs need your attention. Please try again.');
      }).finally(() => { if (current()) setAttentionLoading(false); }),
      fetch('/api/run/last').then((response) => response.json()).catch(() => ({ startedAt: null })),
      fetch('/api/today').then((response) => response.ok ? response.json() : null).catch(() => null),
      fetch('/api/application-reviews').then((response) => response.ok ? response.json() : null).catch(() => null),
    ]);
    if (!current()) return;
    if (Array.isArray(prepared?.applications)) {
      setPreparedCount(prepared.applications.filter((item: { status: string; operator_hold?: unknown }) => item.status === 'ready' && !item.operator_hold).length);
    }
    setLastRunAt(typeof lastRun?.startedAt === 'string' ? lastRun.startedAt : null);
    const validToday = todayStats && typeof todayStats.runs === 'number' && typeof todayStats.submitted === 'number' && typeof todayStats.reviewed === 'number';
    setTodayAvailable(Boolean(validToday));
    if (validToday) setToday(todayStats as TodayStats);
  }, []);

  const [loadedUserId, setLoadedUserId] = useState(user?.id);
  if (loadedUserId !== user?.id) {
    setLoadedUserId(user?.id);
    setApps([]); setAttention([]); setPreparedCount(0);
    setAppsLoading(true); setAttentionLoading(true);
    setAppsError(null); setAttentionError(null); setTodayAvailable(false);
    setLastRunAt(null);
  }
  useEffect(() => {
    if (user?.id) void (async () => { await load(); })();
    return () => { loadRevision.current++; };
  }, [load, user?.id]);

  useEffect(() => {
    applyTheme(theme);
    saveThemePref(theme);
  }, [theme]);

  /**
   * The same poll the Apply panel reads, not a second one against the same
   * endpoint. This only watches for the run ending, to refresh the lists and
   * say so.
   */
  const runStatus = useRunStatus();
  const running = Boolean(runStatus?.running);
  const lastRunAt = runStatus?.startedAt ?? loadedLastRunAt;
  const { exitCode, applicationMode, prepared, applied } = runStatus ?? {};
  const wasRunning = useRef(false);
  useEffect(() => {
    const finished = wasRunning.current && !running;
    wasRunning.current = running;
    if (!finished) return;
    let active = true;
    void (async () => {
      await load();
      if (!active) return;
      window.dispatchEvent(new Event(BILLING_CHANGED));
      setToast(exitCode != null && exitCode !== 0 ? 'The run stopped. Check Activity for the result.' : applicationMode === 'semi-auto' ? `Preparation finished, ${prepared ?? 0} ready for review` : `Run finished${applied ? `, ${applied} submitted` : ''}`);
    })();
    return () => { active = false; };
  }, [running, exitCode, applicationMode, prepared, applied, load]);
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 6000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const stats = useMemo(() => {
    const week = apps.filter((app) => !app.confirmationStatus && daysSince(app.appliedAt) <= 7).length;
    const verification = attention.filter((item) => item.kind === 'verification').length;
    return { week, blocked: attention.length, verification };
  }, [apps, attention]);

  const primaryNav: Array<{ id: Tab; label: string; badge?: number }> = [
    { id: 'run', label: 'Apply' },
    { id: 'attention', label: 'Needs attention', badge: stats.blocked },
    { id: 'prepared', label: 'Prepared Applications', badge: preparedCount },
    { id: 'applications', label: 'Submitted Applications', badge: apps.filter(app => !app.confirmationStatus).length },
  ];
  if (isAdmin) primaryNav.push({ id: 'marketing', label: 'Marketing' });

  /**
   * On a narrow screen the destinations live behind a menu button rather
   * than in a strip that scrolls sideways: seven of them never fit, and a
   * label cut in half is worse than one that is put away. The drawer closes
   * on a choice, on Escape and on a tap outside, and the page underneath
   * does not scroll while it is open.
   */
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const signOutButton = useRef<HTMLButtonElement>(null);
  const go = (next: Tab) => {
    setTab(next);
    setMenuOpen(false);
  };
  useEffect(() => {
    if (!confirmSignOut) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setConfirmSignOut(false);
    };
    window.addEventListener('keydown', close);
    signOutButton.current?.focus();
    return () => window.removeEventListener('keydown', close);
  }, [confirmSignOut]);

  useEffect(() => {
    if (!menuOpen) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('keydown', close);
    };
  }, [menuOpen]);

  if (authLoading) {
    // A visitor who has never signed in here sees the landing straight away; the answer will almost certainly be "signed out".
    if (!wasSignedIn()) return <Landing googleConfigured={googleConfigured} />;
    return <div className="signin-wrap"><div className="job-meta">Loading…</div></div>;
  }
  // Signed out, a visitor gets the landing page rather than a bare sign-in box:
  // nothing behind this point is public, so this page has to do the explaining.
  if (!user) return <Landing googleConfigured={googleConfigured} />;

  return (
    <div className={`app-shell ${tab === 'run' ? 'apply-shell' : ''} ${menuOpen ? 'nav-open' : ''}`}>
      <aside className="sidebar">
        <button
          type="button"
          className={`nav-toggle ${stats.blocked ? 'has-news' : ''}`}
          aria-label={menuOpen ? 'Close menu' : 'Menu'}
          aria-expanded={menuOpen}
          aria-controls="main-nav"
          onClick={() => setMenuOpen((open) => !open)}
        >
          <span className="nav-toggle-bars" aria-hidden="true"><span /><span /><span /></span>
        </button>

        <button className="product" onClick={() => go('run')} aria-label="Go to Apply">
          <span className="product-mark" aria-hidden="true">
            <MascotLogo size={38} />
          </span>
          <Wordmark className="product-name" />
        </button>

        <nav className="side-nav" id="main-nav" aria-label="Main navigation">
          <div className="nav-links">
          <span className="nav-label">Workspace</span>
          {primaryNav.map((item) => (
            <button
              key={item.id}
              className={`side-link ${tab === item.id ? 'active' : ''}`}
              aria-current={tab === item.id ? 'page' : undefined}
              onClick={() => go(item.id)}
            >
              <span>{item.label}</span>
              {item.badge ? <span className="nav-count">{item.badge}</span> : null}
            </button>
          ))}

          {isAdmin && (
            <>
              <span className="nav-label nav-label-tools">Admin</span>
              <button
                className={`side-link ${tab === 'admin' ? 'active' : ''}`}
                aria-current={tab === 'admin' ? 'page' : undefined}
                onClick={() => go('admin')}
              >
                Admin dashboard
              </button>
              <button
                className={`side-link ${tab === 'jobs' ? 'active' : ''}`}
                aria-current={tab === 'jobs' ? 'page' : undefined}
                onClick={() => go('jobs')}
              >
                Jobs
              </button>
            </>
          )}

          <span className="nav-label nav-label-tools">Account</span>
          <button
            className={`side-link ${tab === 'pricing' ? 'active' : ''}`}
            aria-current={tab === 'pricing' ? 'page' : undefined}
            onClick={() => go('pricing')}
          >
            Plans & pricing
          </button>
          <button
            className={`side-link ${tab === 'setup' ? 'active' : ''}`}
            aria-current={tab === 'setup' ? 'page' : undefined}
            onClick={() => go('setup')}
          >
            Settings
          </button>
          <button
            type="button"
            className={`side-link ${tab === 'support' ? 'active' : ''}`}
            aria-current={tab === 'support' ? 'page' : undefined}
            onClick={() => go('support')}
          >
            Support
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 6h16v12H4z" /><path d="m4 7 8 6 8-6" /></svg>
          </button>

          </div>

          {/*
            Who is signed in, and how the app looks, live at the foot of the
            menu on every screen. They were in the page header, which on a
            phone left two controls competing with the title for one row.
          */}
          {/*
            The foot of the menu, as one panel: who is signed in, the plan and
            what is left on it, whether the job boards are signed in, and the
            two controls. Four separate boxes read as four separate things;
            one panel with dividers reads as the account.
          */}
          <div className="nav-foot">
            <div className="nav-card">
              <div className="nav-account">
                {user.avatarUrl
                  ? <img src={user.avatarUrl} alt="" referrerPolicy="no-referrer" />
                  : <span className="nav-account-initial" aria-hidden="true">{(user.name ?? user.email).trim().charAt(0).toUpperCase()}</span>}
                <span className="nav-account-id">
                  <strong>{user.name ?? 'Signed in'}</strong>
                  <span className="job-meta">{user.email}</span>
                </span>
              </div>

              {billing && entitlements && (
                <button
                  type="button"
                  className={`nav-row ${tab === 'pricing' ? 'active' : ''}`}
                  onClick={() => go('pricing')}
                  aria-label="Plan and applications remaining. Opens plans and pricing."
                >
                  <span className="nav-row-main">
                    <span className="nav-row-title">{planName(billing, entitlements.tier === 'admin')}</span>
                    <span className="nav-row-sub">
                      {entitlements.tier === 'admin'
                        ? 'No application limits'
                        : billing.paid.hasActivePass
                          ? billing.paid.expiresAt
                            ? `${billing.paid.unlimitedApplications ? 'Unlimited applications' : billing.paid.remaining} on your pass · until ${shortDate(billing.paid.expiresAt)}`
                            : `${billing.paid.unlimitedApplications ? 'Unlimited applications' : billing.paid.remaining} on your grandfathered pass`
                          : billing.free.allowance > 0
                            ? `${billing.free.remaining} of ${billing.free.allowance} free applications`
                            : 'Choose a pass to keep applying'}
                    </span>
                  </span>
                  {entitlements.tier !== 'admin' && (
                    <span className="nav-row-value">
                      <strong>{billing.paid.unlimitedApplications ? 'Unlimited' : billing.totalRemaining}</strong>
                      {!billing.paid.unlimitedApplications && <span>left</span>}
                    </span>
                  )}
                  <svg className="nav-row-chevron" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
                </button>
              )}

              {boards && (
                <button
                  type="button"
                  className="nav-row nav-sources"
                  onClick={() => { setMenuOpen(false); setBoardsOpen(true); }}
                  aria-haspopup="dialog"
                  aria-label="Job sources: manage connections and employer-site applications."
                  title="Manage job-board connections and employer-site applications."
                >
                  <span className="nav-sources-heading">
                    <span className="nav-row-title">Job sources</span>
                    <svg className="nav-row-chevron" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
                  </span>
                  <span className="nav-board-brands">
                    {visibleJobBoards(boards, entitlements?.joraSignIn === true, entitlements?.indeedApplications === true).map(board => {
                      const connected = boards[board]?.signedIn;
                      return (
                        <span className="nav-board-brand" key={board} title={connected ? 'Connected' : 'Not connected'}>
                          <BoardBrand board={board} compact />
                          <span className={`nav-dot ${connected ? 'on' : 'off'}`} aria-hidden="true" />
                        </span>
                      );
                    })}
                    <span className="nav-board-brand nav-employer-sites" title={boards.employerApplicationsEnabled === false ? 'Employer sites off' : 'Employer sites on'}>
                      <EmployerSitesLabel />
                      <span className={`nav-dot ${boards.employerApplicationsEnabled === false ? 'off' : 'on'}`} aria-hidden="true" />
                    </span>
                  </span>
                </button>
              )}

              {route && (
                <div
                  className="nav-row nav-row-static"
                  title={route.using === 'home'
                    ? 'Applications go out from your own home internet connection while your computer is on.'
                    : route.using === 'proxy'
                      ? 'Applications go out from an internet address dedicated to your account.'
                    : route.exit && route.exitOnline
                      ? `Your ${route.exit === 'home' ? 'home computer' : 'dedicated address'} came back while a browser was already open on the server connection. A browser never changes address part-way, so the next one uses it again.`
                    : route.exit === 'home'
                      ? 'Your home computer is not connected, so applications go out from the Owtomate server.'
                    : route.exit === 'proxy'
                      ? 'Your dedicated address is not answering, so applications go out from the Owtomate server.'
                      : 'Applications go out from the Owtomate server.'}
                >
                  <span className="nav-row-main">
                    <span className="nav-row-title">Connection</span>
                    <span className="nav-row-sub">
                      {route.using !== 'server'
                        ? `${route.using === 'home' ? 'Your home internet' : 'Dedicated address'}${route.exitAddress ? ` · ${route.exitAddress}` : ''}`
                        : !route.exit
                          ? 'Owtomate server'
                          : route.exitOnline
                            ? `Owtomate server · back to ${route.exit === 'home' ? 'home' : 'your address'} after this run`
                            : `Owtomate server · ${route.exit === 'home' ? 'home computer off' : 'dedicated address down'}`}
                    </span>
                  </span>
                  <span className="nav-dots" aria-hidden="true">
                    <span className={`nav-dot ${route.using !== 'server' || !route.exit ? 'on' : 'off'}`} />
                  </span>
                </div>
              )}

              <div className="nav-tools">
                <div className="nav-theme" role="group" aria-label="Theme">
                  {THEME_CYCLE.map((option) => (
                    <button
                      key={option}
                      type="button"
                      className={theme === option ? 'on' : ''}
                      aria-pressed={theme === option}
                      title={option === 'system' ? `Follows your device's light or dark setting (${resolvedTheme('system')} now)` : `Always ${option}`}
                      onClick={() => setTheme(option)}
                    >
                      {THEME_LABEL[option]}
                    </button>
                  ))}
                </div>
                <button type="button" className="nav-signout" onClick={() => { setMenuOpen(false); setConfirmSignOut(true); }}>Sign out</button>
              </div>
            </div>
          </div>
        </nav>
      </aside>

      {/* Tapping beside the drawer closes it, the way every drawer on a phone does. */}
      <button type="button" className="nav-scrim" tabIndex={-1} aria-hidden="true" onClick={() => setMenuOpen(false)} />

      <main className={`main-shell ${tab === 'run' ? 'run-dashboard' : ''} ${tab === 'overview' ? 'overview-dashboard' : ''} ${tab === 'pricing' ? 'pricing-dashboard' : ''}`}>
        <header className="page-header">
          <div>
            <h1>{PAGE_COPY[tab].title}</h1>
            {PAGE_COPY[tab].description && <p>{PAGE_COPY[tab].description}</p>}
          </div>
          <div className="toolbar">
            {running && <span className="badge ok">{runStatus?.applicationMode === 'semi-auto' ? 'Preparing' : 'Running'}</span>}
          </div>
        </header>

        {simulation && (
          <div className="simulation-bar" role="status">
            <span><strong>Preview:</strong> {simulation.group} · {simulation.label}. Nothing you press is sent.</span>
            <button type="button" className="btn" onClick={() => { stopSimulation(); setTab('admin'); }}>Exit preview</button>
          </div>
        )}
        <div className="page-content">
          <Suspense fallback={<div className="job-meta">Loading…</div>}>
          {billing?.personalRenewal?.accountId === user.id && (
            <PersonalRenewalOffer key={user.id} name={user.name ?? ''} renewal={billing.personalRenewal} checkoutEnabled={billing.configured} />
          )}
          {tab === 'run' && (
            <RunPanel
              lastRunAt={lastRunAt}
              onFinished={load}
              onGoPricing={() => setTab('pricing')}
            />
          )}
          {tab === 'overview' && <ApplicationOverview
            week={appsLoading || appsError ? null : stats.week}
            submitted={todayAvailable ? today.submitted : null}
            reviewed={todayAvailable ? today.reviewed : null}
            needsAttention={stats.blocked}
            needsVerification={Boolean(stats.verification)}
            onViewApplications={() => go('applications')}
            onViewAttention={() => go('attention')}
          />}
          {tab === 'attention' && <AttentionPanel items={attention} onCleared={load} loading={attentionLoading} loadError={attentionError} isAdmin={isAdmin} />}
          {tab === 'prepared' && <PreparedApplications running={running} canChangeCoverLetterMode={entitlements?.fineTune} onCountChange={setPreparedCount} onStarted={() => window.dispatchEvent(new Event('entitlements-refresh'))} />}
          {tab === 'marketing' && isAdmin && <MarketingAgent />}
          {tab === 'applications' && (
            <ApplicationsPanel apps={apps} loading={appsLoading} loadError={appsError} onChange={setApps} followUpDays={FOLLOW_UP_DAYS} showSkipped={isAdmin} showCosts={isAdmin} showHrOutreach={isAdmin || entitlements?.tier === 'intensive'} />
          )}
          {tab === 'admin' && isAdmin && <AdminPanel />}
          {tab === 'jobs' && isAdmin && <JobsPanel />}
          {tab === 'pricing' && <PricingPanel />}
          {tab === 'setup' && <SetupPanel key={openJobPreferences ? 'job-preferences' : 'settings'} initialStep={openJobPreferences ? 'looking' : null} />}
          {tab === 'support' && <SupportPanel />}
          </Suspense>
        </div>
      </main>

      {user.lowMatchesNotice && dismissedNoticeFor !== user.id && (
        <Suspense fallback={null}>
          <LowMatchesDialog
            {...user.lowMatchesNotice}
            firstName={user.name?.trim().split(/\s+/)[0] || 'Sukanth'}
            onSaveDismissal={async () => {
              const response = await fetch('/api/dashboard/low-matches/dismiss', { method: 'POST', signal: AbortSignal.timeout(10_000) });
              if (!response.ok) throw new Error('Could not save notice dismissal');
            }}
            onDismiss={() => setDismissedNoticeFor(user.id)}
            onReviewPreferences={() => {
              setDismissedNoticeFor(user.id);
              setOpenJobPreferences(true);
              go('setup');
              window.scrollTo({ top: 0 });
            }}
          />
        </Suspense>
      )}

      {boardsOpen && boards && <JobBoardsDialog boards={boards} joraSignIn={entitlements?.joraSignIn === true} indeedSignIn={entitlements?.indeedApplications === true} onClose={() => setBoardsOpen(false)} onSignIn={() => go('run')} />}

      {confirmSignOut && (
        <div className="overlay center" onClick={() => setConfirmSignOut(false)}>
          <div
            className="card confirm"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="sign-out-title"
            aria-describedby="sign-out-description"
            onClick={(event) => event.stopPropagation()}
          >
            <h2 id="sign-out-title">Sign out of Owtomate?</h2>
            <p id="sign-out-description" className="dim">
              Any run already going keeps running. You will need to sign in again to see it.
            </p>
            <div className="confirm-actions">
              <button className="btn" onClick={() => setConfirmSignOut(false)}>Stay signed in</button>
              <button ref={signOutButton} className="btn btn-danger-solid" onClick={() => { setConfirmSignOut(false); void signOut(); }}>
                Sign out
              </button>
            </div>
          </div>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
