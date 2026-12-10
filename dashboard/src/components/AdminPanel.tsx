import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PAID_PLANS, PASS_PLAN_KEYS, aud } from '../pricing';
import { api } from '../adminApi';
import { useNow } from '../useNow';
import { ServerView } from './ServerView';
import { EnvView } from './EnvView';
import { SimulateView } from './SimulateView';
import { ProxiesView } from './ProxiesView';
import { BlogView } from './BlogView';
import { VisitorsView } from './VisitorsView';
import { AdminEmailDialog } from './AdminEmailDialog';
import { AdminUserPreferences } from './AdminUserPreferences';
import { AdminUserDashboard } from './AdminUserDashboard';
import {AdminBonusRun} from './AdminBonusRun';
import { RenewalOfferPreview } from './RenewalOfferPreview';
import type { RenewalOffer } from '../renewal-offer';
import type { LowMatchesNoticeStatus } from '../low-matches-notice';
import type { AdminPreferenceSection } from '../admin-user-preferences';
import { RunDiagnostics } from './RunDiagnostics';
import type { RouteStatus } from '../route';
import { StackedTable } from './StackedTable';
import { runDeviceLabel, type RunDevice } from '../run-device';
import { formatRunCost,runCostTitle,type RunCost } from '../run-cost';
import { APPLICATION_MODELS, applicationModelLabel, type ApplicationModel } from '../../../seek-bot/src/application-model-catalog';
import { RUN_FILTER_LABELS } from '../../../seek-bot/src/run-progress';
import type { AdminRunProgress } from '../admin-run-progress';

/**
 * The operator's dashboard: the whole installation at a glance, every
 * account with its controls, and every run with its console.
 *
 * Everything here is served by /api/admin, which refuses anyone who is not
 * an admin on every request; this page only decides what to show.
 */

/** What an account's exit is doing, in one line. */
function exitLine(status: RouteStatus & { exitProblem: string | null }, name: string): string {
  if (!status.exitOnline) return `${name} not answering${status.exitProblem ? `: ${status.exitProblem}` : ''} · applying from the server`;
  const address = status.exitAddress ? ` · ${status.exitAddress}` : '';
  return `${name} connected${address} · using ${status.using === 'server' ? 'the server until its browser closes' : 'it'}`;
}

interface AdminUser {
  id: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
  createdAt: string;
  lastLoginAt: string | null;
  blockedAt: string | null;
  admin: boolean;
  plan: string;
  allowance: { freeRemaining: number; paidRemaining: number; paidExpiresAt: string | null; unlimited?: boolean };
  setupMissing: string[];
  emailedAt: string | null;
  resumes: number;
  boards: { seek: boolean | null; indeed: boolean | null };
  autoApply: { runsPerDay: number; usedToday: number; paused: boolean; canPause: boolean; nextRunAt: string | null; applicationMode: 'auto' | 'semi-auto' | null };
  overrides: { evaluationsPerRun: number | null; maxApplicationsPerRun: number | null };
  applicationModel: ApplicationModel;
  route: {
    homePort: number | null;
    proxy: { address: string; username: string } | null;
    pooled: string | null;
    status: RouteStatus & { exitProblem: string | null };
  };
  applications: { total: number; week: number; today: number; preparedTotal?: number };
  lastRun: { startedAt: string; finishedAt: string | null; exitCode: number | null; trigger: string; initiatorDevice: RunDevice | null } | null;
  running: boolean;
  signingIn: boolean;
}

interface AdminRun {
  id: string;
  userId: string;
  email: string;
  name: string | null;
  mode: string;
  trigger: string;
  startedBy: string | null;
  initiatorDevice: RunDevice | null;
  startedAt: string;
  finishedAt: string | null;
  exitCode: number | null;
  applied: number | null;
  prepared: number;
  bonus: boolean;
  progress: AdminRunProgress | null;
  cost: RunCost|null;
  hasLog: boolean;
  running: boolean;
}

interface Overview {
  users: { total: number; newThisWeek: number; activeThisWeek: number };
  passes: { essential: number; jobSearch: number; intensive: number };
  today: { runs: number; applications: number; failedRuns: number };
  week: { applications: number };
  revenueCents: { last30Days: number; total: number };
  capacity: { running: number; lanes: number };
  redditCapi: {
    configured: boolean;
    pixelId: string | null;
    accepted: number;
    rejected: number;
    failed: number;
    lastAt: string | null;
    lastError: string | null;
  };
  recentRuns: AdminRun[];
}

interface UserDetail extends AdminUser {
  renewalOfferPreview?: RenewalOffer;
  lowMatchesNoticeStatus?: LowMatchesNoticeStatus;
  preferences: AdminPreferenceSection[];
  passes: Array<{
    id: string;
    plan: string;
    amountPaidCents: number;
    granted: boolean;
    test: boolean;
    paidAt: string;
    applications: { total: number; used: number };
    /** Null only for grandfathered passes sold without an expiry. */
    expiresAt: string | null;
    active: boolean;
  }>;
  runs: AdminRun[];
  recentApplications: Array<{ jobId: string; title: string; company: string; platform: string; external: boolean; appliedAt: string }>;
}

const TIME_ZONE = 'Australia/Sydney';
const when = (iso: string | null) =>
  iso ? new Intl.DateTimeFormat('en-AU', { dateStyle: 'medium', timeStyle: 'short', timeZone: TIME_ZONE }).format(new Date(iso)) : '-';


function NextRun({ user }: { user: Pick<AdminUser, 'autoApply' | 'blockedAt'> }) {
  const now = useNow();
  const { paused, nextRunAt, applicationMode } = user.autoApply;
  if (user.blockedAt) return <span className="badge muted">Blocked</span>;
  if (paused) return <span className="job-meta">Paused</span>;
  if (!nextRunAt) return <span className="job-meta">Not scheduled</span>;
  return <><time dateTime={nextRunAt}>{when(nextRunAt)}</time>
    <div className="job-meta">{Date.parse(nextRunAt) <= now ? 'Waiting to start · ' : ''}{applicationMode === 'semi-auto' ? 'Semi auto' : 'Auto apply'}</div></>;
}

function duration(run: Pick<AdminRun, 'startedAt' | 'finishedAt' | 'running'>): string {
  // Runs from before finish times were recorded have no end to measure to.
  if (!run.finishedAt && !run.running) return '-';
  const end = run.finishedAt ? Date.parse(run.finishedAt) : Date.now();
  const seconds = Math.max(0, Math.round((end - Date.parse(run.startedAt)) / 1000));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return h ? `${h}h ${m}m` : m ? `${m}m ${s}s` : `${s}s`;
}

function runStatus(run: AdminRun): { label: string; tone: string } {
  if (run.running) return { label: 'Running', tone: 'info' };
  if (!run.finishedAt) return { label: 'Not recorded', tone: 'muted' };
  if (run.exitCode === 0) return { label: 'Finished', tone: 'ok' };
  if (run.exitCode === null) return { label: 'Stopped', tone: 'warn' };
  return { label: `Failed (exit ${run.exitCode})`, tone: 'bad' };
}

const TRIGGER_LABEL: Record<string, string> = { manual: 'Manually started', onboarding: 'First run', auto: 'Scheduled', admin: 'By an admin' };

const formatRunCount = (count: number | null): string => count === null ? '—' : count.toLocaleString('en-AU');

function RunProgress({ progress, running }: { progress: AdminRunProgress | null; running: boolean }) {
  if (!progress) return <span className="job-meta">{running ? 'Waiting for progress' : 'Counts unavailable'}</span>;
  const filters = Object.entries(RUN_FILTER_LABELS)
    .map(([key, label]) => [label, progress.filters[key as keyof typeof RUN_FILTER_LABELS] ?? 0] as const)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1]);
  const extras = [
    ['Sources', progress.sources.join(', ') || null],
    ['Review limit', progress.reviewLimit === 'unlimited' ? 'Unlimited' : progress.reviewLimit?.toLocaleString('en-AU') ?? null],
    ['Needs attention', progress.needsAttention?.toLocaleString('en-AU') ?? null],
    ['Logged errors', progress.errors?.toLocaleString('en-AU') ?? null],
    ['Unconfirmed sends', progress.unconfirmed?.toLocaleString('en-AU') ?? null],
  ].filter(([, value]) => value !== null);
  return <>
    <dl className="admin-run-totals">
      <div><dt>Jobs found</dt><dd>{formatRunCount(progress.found)}</dd></div>
      <div><dt>Reviewed</dt><dd title={progress.reviewedEstimated ? 'Estimated from the saved run log' : 'New AI reviews'}>
        {progress.reviewedEstimated && progress.reviewed !== null ? '≈' : ''}{formatRunCount(progress.reviewed)}
      </dd></div>
      <div><dt>Matched</dt><dd>{formatRunCount(progress.matched)}</dd></div>
    </dl>
    {(extras.length > 0 || filters.length > 0 || progress.reviewedEstimated) && <details className="admin-run-details">
      <summary>More details</summary>
      <dl className="admin-run-breakdown">
        {extras.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        {filters.map(([label, count]) => <div key={label}><dt>{label}</dt><dd>{formatRunCount(count)}</dd></div>)}
      </dl>
      {progress.reviewedEstimated && <p className="job-meta">The review count comes from older logs and may include reused reviews.</p>}
    </details>}
  </>;
}


// ------------------------------------------------------------------ run screenshots
function RunLog({ run, onClose }: { run: AdminRun; onClose: () => void }) {
  return <div className="overlay" onClick={onClose}>
    <div className="card admin-log" role="dialog" aria-modal="true" aria-label="Run screenshots" onClick={event => event.stopPropagation()}>
      <div className="admin-log-head">
        <div><h2>{run.name || run.email}</h2><p className="job-meta">{when(run.startedAt)}</p></div>
        <button className="btn" onClick={onClose}>Close</button>
      </div>
      <RunDiagnostics runId={run.id} />
    </div>
  </div>;
}

// ------------------------------------------------------------------ runs table
function RunsTable({ runs, onOpen, showUser = true }: { runs: AdminRun[]; onOpen: (run: AdminRun) => void; showUser?: boolean }) {
  if (!runs.length) return <p className="job-meta admin-empty">No runs yet.</p>;
  return (
    <div className="table-wrap">
      <StackedTable>
        <thead>
          <tr>
            {showUser && <th>Account</th>}
            <th>Started</th>
            <th>How</th>
            <th title="Device reported by the browser when Start was pressed">Device</th>
            <th>Took</th>
            <th>Job search</th>
            <th>Submitted</th>
            <th>Prepared</th>
            <th>Total cost</th>
            <th>Result</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => {
            const status = runStatus(run);
            return (
              <tr key={run.id}>
                {showUser && (
                  <td>
                    <div className="job-title">{run.name || run.email}</div>
                    {run.name && <div className="job-meta">{run.email}</div>}
                  </td>
                )}
                <td className="nowrap">{when(run.startedAt)}</td>
                <td>
                  {run.bonus ? 'Bonus run' : run.mode === 'scan' ? 'Queue scan' : TRIGGER_LABEL[run.trigger] ?? run.trigger}
                  {run.startedBy && <div className="job-meta">{run.startedBy}</div>}
                </td>
                <td>{runDeviceLabel(run.initiatorDevice, run.trigger)}</td>
                <td className="nowrap">{duration(run)}</td>
                <td className="admin-run-search"><RunProgress progress={run.progress} running={run.running} /></td>
                <td>{run.applied ?? '-'}</td>
                <td>{run.prepared}</td>
                <td className="nowrap" title={runCostTitle(run.cost)}>{formatRunCost(run.cost)}</td>
                <td><span className={`badge ${status.tone}`}>{status.label}</span></td>
                <td className="nowrap">
                  <button className="btn btn-small" onClick={() => onOpen(run)}>Screenshots</button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </StackedTable>
    </div>
  );
}

// ------------------------------------------------------------------ overview
function OverviewView({ onOpenRun }: { onOpenRun: (run: AdminRun) => void }) {
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    api<Overview>('/overview').then(setData).catch((reason) => setError((reason as Error).message));
  }, []);
  useEffect(() => {
    load();
    const id = window.setInterval(load, 20_000);
    return () => window.clearInterval(id);
  }, [load]);

  if (error) return <div className="banner banner-bad">{error}</div>;
  if (!data) return <p className="job-meta">Loading…</p>;
  const capi = data.redditCapi;
  const capiUnsent = capi.rejected + capi.failed;
  const tiles: { label: string; value: string | number; note: string; bad?: boolean }[] = [
    { label: 'Accounts', value: data.users.total, note: `${data.users.newThisWeek} new · ${data.users.activeThisWeek} signed in this week` },
    { label: 'Active passes', value: data.passes.essential + data.passes.jobSearch + data.passes.intensive, note: `${data.passes.essential} Essential · ${data.passes.jobSearch} Active · ${data.passes.intensive} Intensive` },
    { label: 'Running now', value: `${data.capacity.running} of ${data.capacity.lanes}`, note: 'browser lanes in use' },
    { label: 'Runs today', value: data.today.runs, note: data.today.failedRuns ? `${data.today.failedRuns} failed` : 'none failed', bad: data.today.failedRuns > 0 },
    { label: 'Applications', value: data.today.applications, note: `today · ${data.week.applications} this week` },
    { label: 'Revenue', value: aud(data.revenueCents.last30Days), note: `last 30 days · ${aud(data.revenueCents.total)} all time` },
    {
      label: 'Ad conversions',
      // Counted since the last restart, so "none yet" is the normal reading on a quiet morning.
      value: capi.configured ? capi.accepted : 'Off',
      note: capi.configured
        ? capiUnsent
          ? `${capiUnsent} not delivered since restart`
          : `sent to Reddit · ${capi.pixelId ?? ''}`
        : 'no conversion token set',
      bad: capi.configured && capiUnsent > 0,
    },
  ];
  const running = data.recentRuns.filter((run) => run.running);
  return (
    <div className="admin-stack">
      {/*
        Reddit's own words, not ours. A wrong token scope, a currency that does
        not match the ad account and a malformed event all come back here with
        different text, and guessing between them from a counter wastes an
        afternoon.
      */}
      {capi.configured && capi.lastError && capiUnsent > 0 ? (
        <div className="banner banner-bad">
          Reddit rejected the last conversion: {capi.lastError}
        </div>
      ) : null}
      <div className="admin-tiles">
        {tiles.map((tile) => (
          <div className="card admin-tile" key={tile.label}>
            <span className="job-meta">{tile.label}</span>
            <strong>{tile.value}</strong>
            <span className={`job-meta${tile.bad ? ' admin-bad' : ''}`}>{tile.note}</span>
          </div>
        ))}
      </div>
      <section className="card admin-section">
        <h3>Running now</h3>
        <RunsTable runs={running} onOpen={onOpenRun} />
      </section>
      <section className="card admin-section">
        <h3>Recent runs</h3>
        <RunsTable runs={data.recentRuns.slice(0, 15)} onOpen={onOpenRun} />
      </section>
    </div>
  );
}

// ------------------------------------------------------------------ one account
function UserDrawer({ userId, onClose, onChanged, onOpenRun, onEmail }: {
  userId: string;
  onClose: () => void;
  onChanged: () => void;
  onOpenRun: (run: AdminRun) => void;
  onEmail: (userId: string) => void;
}) {
  const [user, setUser] = useState<UserDetail | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [grantPlan, setGrantPlan] = useState<string>('job-search-pass');
  const [previewingRenewal, setPreviewingRenewal] = useState(false);
  const [confirmEmail, setConfirmEmail] = useState('');
  const [evaluationsInput, setEvaluationsInput] = useState('');
  const [modelInput, setModelInput] = useState<ApplicationModel>('celeris');
  const [homeRouteInput, setHomeRouteInput] = useState('');
  const [externalJobUrl, setExternalJobUrl] = useState('');
  const [repairPriorRuns,setRepairPriorRuns]=useState(true);
  const [repairCount,setRepairCount]=useState<number|null>(null);
  const [runConfirmation, setRunConfirmation] = useState<{
    userId: string; email: string; kind: 'run' | 'hosted-run' | 'external-run' | 'stop';
    title: string; description: string; button: string; url?: string;
    applicationMode?: 'auto' | 'semi-auto'; repairPriorRuns?: boolean;
  } | null>(null);
  const confirmingRun = useRef(false);
  const runDialog = useRef<HTMLDivElement>(null);
  const runCancel = useRef<HTMLButtonElement>(null);
  // The saved proxy's password never comes back from the server, so the field shows a stand-in and is only sent when edited.
  const [proxyInput, setProxyInput] = useState('');
  const savedProxy = user?.route.proxy ? `socks5://${user.route.proxy.username}:••••••@${user.route.proxy.address}` : '';

  const load = useCallback(() => {
    api<UserDetail>(`/users/${userId}`).then(setUser).catch((reason) => setError((reason as Error).message));
    api<{applications:unknown[]}>(`/users/${userId}/repair-preview`).then(value=>setRepairCount(value.applications.length)).catch(()=>setRepairCount(null));
  }, [userId]);
  useEffect(load, [load]);
  useEffect(() => {
    if (!runConfirmation) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    runCancel.current?.focus();
    const keepFocus = (event: FocusEvent) => {
      if (event.target instanceof Node && !runDialog.current?.contains(event.target)) runCancel.current?.focus();
    };
    document.addEventListener('focusin', keepFocus);
    return () => {
      document.removeEventListener('focusin', keepFocus);
      if (previous?.isConnected) previous.focus();
    };
  }, [runConfirmation]);
  // Reflects the server's own numbers, including after a save is clamped to
  // the platform ceiling — not just what was typed.
  const [formUser, setFormUser] = useState(user);
  if (formUser !== user) {
    setFormUser(user);
    setEvaluationsInput(user?.overrides.evaluationsPerRun != null ? String(user.overrides.evaluationsPerRun) : '');
    setModelInput(user?.applicationModel ?? 'celeris');
    setHomeRouteInput(user?.route.homePort != null ? String(user.route.homePort) : '');
    setProxyInput(user?.route.proxy ? `socks5://${user.route.proxy.username}:••••••@${user.route.proxy.address}` : '');
  }

  function saveLimits() {
    const parse = (raw: string): number | null | 'invalid' => {
      const trimmed = raw.trim();
      if (!trimmed) return null;
      const parsed = Number(trimmed);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 'invalid';
    };
    const evaluationsPerRun = parse(evaluationsInput);
    const homeRoutePort = parse(homeRouteInput);
    if (homeRoutePort === 'invalid' || (homeRoutePort !== null && (!Number.isInteger(homeRoutePort) || homeRoutePort < 1024 || homeRoutePort > 65535))) {
      setError('The home route port must be a whole number from 1024 to 65535, or blank for none.');
      return;
    }
    if (evaluationsPerRun === 'invalid') {
      setError('Limits must be a positive number, or left blank to use the plan default.');
      return;
    }
    const proxyChanged = proxyInput.trim() !== savedProxy;
    void act(
      'limits',
      `/users/${user!.id}/limits`,
      {
        method: 'POST',
        json: {
          evaluationsPerRun,
          maxApplicationsPerRun: null,
          homeRoutePort,
          ...(proxyChanged ? { proxy: proxyInput.trim() || null } : {}),
        },
      },
      'Limits saved.',
    );
  }

  function startExternalJob() {
    const url = externalJobUrl.trim();
    if (!url) {
      setError('Paste the job URL.');
      return;
    }
    if (!user || busy !== null || user.running) return;
    setRunConfirmation({ userId: user.id, email: user.email, url, kind: 'external-run',
      title: 'Apply to this job?', description: `This can submit a real application as ${user.email}.`, button: 'Apply to URL' });
  }

  function requestRun(kind: 'run' | 'hosted-run' | 'stop') {
    if (!user || busy !== null || confirmingRun.current || (kind === 'stop') !== user.running) return;
    const applicationMode = user.autoApply.applicationMode ?? 'auto';
    const prepares = applicationMode === 'semi-auto';
    const description = kind === 'stop' ? `Stop the run for ${user.email}? Anything already submitted stays submitted.`
      : kind === 'run' && repairPriorRuns ? `Start a run for ${user.email}? Eligible previously approved applications may be submitted; otherwise ${prepares ? 'new applications are prepared for confirmation' : 'real applications are submitted under their plan'}.`
      : `Start a ${kind === 'hosted-run' ? 'job-board-only ' : ''}run for ${user.email}? ${prepares ? 'Applications are prepared for confirmation.' : 'This can submit real applications under their plan.'}${kind === 'hosted-run' ? ' Employer websites are skipped.' : ''}`;
    setRunConfirmation({ userId: user.id, email: user.email, kind,
      title: kind === 'stop' ? 'Stop this run?' : 'Start this run?', description,
      button: kind === 'stop' ? 'Stop run' : 'Start run', applicationMode,
      ...(kind === 'run' ? { repairPriorRuns } : {}) });
  }

  async function confirmRun() {
    if (!runConfirmation || busy !== null || confirmingRun.current || !user || runConfirmation.userId !== userId
      || (runConfirmation.kind === 'stop') !== user.running) return;
    confirmingRun.current = true;
    const target = runConfirmation;
    setRunConfirmation(null);
    try {
      await act(target.kind, `/users/${target.userId}/${target.kind === 'stop' ? 'stop' : 'run'}`, {
        method: 'POST', json: target.kind === 'stop' ? {}
          : target.kind === 'external-run' ? { externalUrl: target.url }
          : { applicationMode: target.applicationMode, ...(target.kind === 'hosted-run' ? { scope: 'hosted' } : { repairPriorRuns: target.repairPriorRuns }) },
      }, target.kind === 'stop' ? 'Stop requested.' : target.kind === 'external-run' ? 'Direct website application started.'
        : target.kind === 'hosted-run' ? 'Job-board-only run started.' : 'Run started.');
    } finally { confirmingRun.current = false; }
  }

  async function act(label: string, path: string, init: RequestInit & { json?: unknown }, done: string) {
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      const result=await api<{notice?:string|null}>(path, init);
      setNotice(result.notice||done);
      load();
      onChanged();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="overlay" onClick={onClose}>
      <aside className="drawer admin-drawer" inert={runConfirmation !== null} onClick={(event) => event.stopPropagation()}>
        <div className="drawer-head">
          <div className="minw">
            <h2>{user?.name || user?.email || 'Account'}</h2>
            {user && (
              <div className="job-meta">
                {user.email} · joined {when(user.createdAt)} · last signed in {when(user.lastLoginAt)}
              </div>
            )}
          </div>
          <button className="btn" onClick={onClose}>Close</button>
        </div>

        <div className="drawer-body">
          {error && <div className="banner banner-bad" role="alert">{error}</div>}
          {notice && <div className="banner" role="status">{notice}</div>}
          {!user ? (
            !error && <p className="job-meta">Loading…</p>
          ) : (
            <>
              <div className="section admin-badges">
                {user.admin && <span className="badge info">Admin</span>}
                {user.blockedAt && <span className="badge bad">Blocked</span>}
                <span className="badge muted">{user.plan}</span>
                {user.running && <span className="badge info">Running</span>}
                {user.signingIn && <span className="badge warn">Signing in</span>}
                {user.setupMissing.length ? <span className="badge warn">Setup: {user.setupMissing.length} steps left</span> : <span className="badge ok">Set up</span>}
              </div>

              <div className="section">
                <h3>Status</h3>
                <dl className="admin-facts">
                  <dt>Applications left</dt>
                  <dd>
                    {user.admin || user.allowance.unlimited ? 'Unlimited' : `${user.allowance.freeRemaining} free · ${user.allowance.paidRemaining} paid`}
                    {user.allowance.paidExpiresAt && <span className="job-meta"> (paid until {when(user.allowance.paidExpiresAt)})</span>}
                  </dd>
                  <dt>Applications sent</dt>
                  <dd>{user.applications.total} total · {user.applications.week} this week · {user.applications.today} today</dd>
                  {user.applications.preparedTotal !== undefined && <>
                    <dt>Applications prepared</dt>
                    <dd title="Unique jobs with a saved prepared application, including those later submitted, dismissed or failed. This total can overlap with applications sent.">{user.applications.preparedTotal} total</dd>
                  </>}
                  <dt>Job boards</dt>
                  <dd>
                    SEEK {user.boards.seek === true ? 'signed in' : user.boards.seek === false ? 'signed out' : 'not checked'} ·
                    {' '}Indeed {user.boards.indeed === true ? 'signed in' : user.boards.indeed === false ? 'signed out' : 'not checked'}
                  </dd>
                  <dt>Resumes</dt>
                  <dd>{user.resumes}</dd>
                  <dt>Runs today</dt>
                  <dd>{user.autoApply.usedToday} scheduled</dd>
                  <dt>Next run (Sydney)</dt>
                  <dd><NextRun user={user} /></dd>
                  {user.setupMissing.length > 0 && (
                    <>
                      <dt>Setup still needed</dt>
                      <dd>
                        {user.setupMissing.join(', ')}{' '}
                        <button type="button" className="btn btn-small" onClick={() => onEmail(user.id)}>Email them</button>
                      </dd>
                    </>
                  )}
                  {user.emailedAt && (
                    <>
                      <dt>Last emailed</dt>
                      <dd>{when(user.emailedAt)}</dd>
                    </>
                  )}
                </dl>
              </div>

              {user.lowMatchesNoticeStatus && (
                <section className="section" aria-labelledby="low-matches-status-heading">
                  <h3 id="low-matches-status-heading">Low-matches popup</h3>
                  <dl className="admin-facts">
                    <dt>First shown</dt>
                    <dd>{user.lowMatchesNoticeStatus.shownAt ? when(user.lowMatchesNoticeStatus.shownAt) : 'No display recorded'}</dd>
                    <dt>Dismissed</dt>
                    <dd>{user.lowMatchesNoticeStatus.dismissedAt ? when(user.lowMatchesNoticeStatus.dismissedAt)
                      : user.lowMatchesNoticeStatus.dismissed ? 'Yes (time unavailable)' : 'Awaiting dismissal'}</dd>
                  </dl>
                </section>
              )}

              <AdminUserDashboard key={user.id} userId={user.id} email={user.email} onChanged={onChanged} />
              <AdminBonusRun key={`bonus-${user.id}`} userId={user.id} mode={user.autoApply.applicationMode??'auto'}/>
              <AdminUserPreferences sections={user.preferences ?? []} />

              <div className="section">
                <h3>Controls</h3>
                <div className="admin-controls">
                  <div className="admin-button-row">
                    <label htmlFor="admin-future-run-model">Future run model</label>
                    <select id="admin-future-run-model" className="input" value={modelInput} disabled={busy !== null}
                      onChange={event => setModelInput(event.target.value as ApplicationModel)}>
                      {APPLICATION_MODELS.map(model => <option key={model} value={model}>{applicationModelLabel(model)}</option>)}
                    </select>
                    <button className="btn btn-outline" disabled={busy !== null || modelInput === (user.applicationModel ?? 'celeris')}
                      onClick={() => act('application-model', `/users/${user.id}/application-model`, { method: 'POST', json: { model: modelInput } }, 'Future run model saved.')}>
                      {busy === 'application-model' ? 'Saving…' : 'Save model'}
                    </button>
                  </div>
                  <p className="job-meta">Used for applying and recovery review in future manual and scheduled runs.</p>
                  {user.autoApply.runsPerDay > 0 && (
                    <label className="admin-switch-row">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={!user.autoApply.paused}
                        className={`auto-switch${user.autoApply.paused ? '' : ' on'}`}
                        disabled={busy !== null}
                        onClick={() => act('auto', `/users/${user.id}/auto-apply`, { method: 'POST', json: { enabled: user.autoApply.paused } }, user.autoApply.paused ? 'Automatic runs switched on.' : 'Automatic runs switched off.')}
                      >
                        <span className="auto-switch-knob" aria-hidden="true" />
                      </button>
                      <span>Auto apply {user.autoApply.paused ? 'off' : `on · ${user.autoApply.runsPerDay} ${user.autoApply.runsPerDay === 1 ? 'run' : 'runs'} a day`}</span>
                    </label>
                  )}
                  {!user.running&&<label className="job-meta"><input type="checkbox" checked={repairPriorRuns} onChange={event=>setRepairPriorRuns(event.target.checked)} /> Recover eligible failed approved applications{repairCount!==null?` (${repairCount} eligible)`:''}. A recovery run retries that batch. If none are eligible, start the usual search.</label>}
                  <div className="admin-button-row">
                    {user.running ? (
                      <button
                        className="btn btn-danger"
                        disabled={busy !== null}
                        onClick={() => requestRun('stop')}
                      >
                        Stop run
                      </button>
                    ) : (
                      <>
                        <button
                          className="btn primary"
                          disabled={busy !== null}
                          onClick={() => requestRun('run')}
                        >
                          {busy === 'run' ? 'Starting…' : 'Start run'}
                        </button>
                        <button
                          className="btn"
                          disabled={busy !== null}
                          onClick={() => requestRun('hosted-run')}
                        >
                          {busy === 'hosted-run' ? 'Starting…' : 'Job boards only'}
                        </button>
                      </>
                    )}
                    <button
                      className="btn"
                      disabled={busy !== null}
                      onClick={() => window.confirm(`Sign ${user.email} out of every device?`)
                        && act('sign-out', `/users/${user.id}/sign-out`, { method: 'POST', json: {} }, 'Signed out everywhere.')}
                    >
                      Sign out everywhere
                    </button>
                    <button
                      className="btn"
                      disabled={busy !== null}
                      onClick={() => window.confirm(user.admin ? `Remove admin access for ${user.email}?` : `Make ${user.email} an admin? Admins control every account.`)
                        && act('admin', `/users/${user.id}/admin`, { method: 'POST', json: { admin: !user.admin } }, user.admin ? 'Admin access removed.' : 'Admin access given.')}
                    >
                      {user.admin ? 'Remove admin' : 'Make admin'}
                    </button>
                  </div>
                  <div className="admin-direct-run">
                    <label htmlFor={`external-job-${user.id}`}>Job URL</label>
                    <div className="admin-button-row">
                      <input
                        id={`external-job-${user.id}`}
                        className="input"
                        type="url"
                        inputMode="url"
                        autoComplete="off"
                        spellCheck={false}
                        placeholder="https://careers.example.com/job/..."
                        value={externalJobUrl}
                        disabled={busy !== null || user.running}
                        onChange={(event) => setExternalJobUrl(event.target.value)}
                      />
                      <button className="btn primary" disabled={busy !== null || user.running || !externalJobUrl.trim()} onClick={startExternalJob}>
                        {busy === 'external-run' ? 'Starting…' : 'Apply to URL'}
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              <div className="section">
                <h3>Limits</h3>
                <p className="job-meta">
                  {user.admin
                    ? 'Caps this operator account, for cost control or a one-off case. A number here wins over whatever the account sets on its own Apply page. Leave a field blank for no limit.'
                    : `Overrides ${user.plan}'s own numbers for this account, for cost control or a one-off case. Leave a field blank to go back to the plan default.`}
                </p>
                <div className="admin-controls">
                  <label className="admin-switch-row">
                    <span>Jobs reviewed per run</span>
                    <input
                      className="input"
                      type="number"
                      min={1}
                      placeholder={user.admin ? 'No limit' : 'Plan default'}
                      value={evaluationsInput}
                      onChange={(event) => setEvaluationsInput(event.target.value)}
                    />
                  </label>
                  <label className="admin-switch-row">
                    <span>
                      Home route port
                      <span className="job-meta" style={{ display: 'block' }}>
                        {user.route.homePort === null
                          ? 'None.'
                          : user.route.proxy
                            ? 'Not used while a proxy is set.'
                            : exitLine(user.route.status, 'Home machine')}
                      </span>
                    </span>
                    <input
                      className="input"
                      type="number"
                      min={1024}
                      max={65535}
                      placeholder="None"
                      value={homeRouteInput}
                      onChange={(event) => setHomeRouteInput(event.target.value)}
                    />
                  </label>
                  <label className="admin-switch-row">
                    <span>
                      Proxy
                      <span className="job-meta" style={{ display: 'block' }}>
                        {user.route.proxy
                          ? exitLine(user.route.status, 'Proxy')
                          : user.route.pooled
                            ? `From the Webshare pool: ${user.route.pooled} · ${exitLine(user.route.status, 'proxy')}. A proxy set here replaces it.`
                            : 'None. SOCKS5 only: socks5://user:pass@host:port, or host:port:user:pass. Used instead of the pool and the home route.'}
                      </span>
                    </span>
                    <input
                      className="input"
                      type="text"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="None"
                      value={proxyInput}
                      onFocus={(event) => proxyInput === savedProxy && savedProxy && event.target.select()}
                      onChange={(event) => setProxyInput(event.target.value)}
                    />
                  </label>
                  <div className="admin-button-row">
                    <button className="btn primary" disabled={busy !== null} onClick={saveLimits}>
                      {busy === 'limits' ? 'Saving…' : 'Save limits'}
                    </button>
                  </div>
                </div>
              </div>

              <div className="section">
                <h3>Passes</h3>
                {user.renewalOfferPreview && (
                  <button className="btn btn-small" type="button" onClick={() => setPreviewingRenewal(true)}>Preview renewal offer</button>
                )}
                {user.passes.length ? (
                  <ul className="admin-list">
                    {user.passes.map((pass) => (
                      <li key={pass.id}>
                        <div>
                          <strong>{pass.plan}</strong>{' '}
                          {pass.granted
                            ? <span className="badge muted">Given by admin</span>
                            : <span className="job-meta">{aud(pass.amountPaidCents)}{pass.test && <> <span className="badge warn">Test payment</span></>}</span>}
                          <div className="job-meta">
                            {pass.applications.used} of {pass.applications.total} used{pass.expiresAt ? ` · ${pass.active ? 'until' : 'ended'} ${when(pass.expiresAt)}` : pass.active ? ' · no expiry' : ' · fully used'}
                          </div>
                        </div>
                        <span className={`badge ${pass.active ? 'ok' : 'muted'}`}>{pass.active ? 'Active' : 'Ended'}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="job-meta">No passes.</p>
                )}
                <div className="admin-button-row">
                  <select className="input" value={grantPlan} onChange={(event) => setGrantPlan(event.target.value)} aria-label="Pass to give">
                    {PASS_PLAN_KEYS.map((key) => PAID_PLANS[key]).map((plan) => (
                      <option key={plan.key} value={plan.key}>{plan.name} · {plan.key === 'intensive-pass' ? 'Unlimited' : plan.applications} applications</option>
                    ))}
                  </select>
                  <button
                    className="btn"
                    disabled={busy !== null}
                    onClick={() => window.confirm(`Give ${user.email} a free ${PAID_PLANS[grantPlan as keyof typeof PAID_PLANS]?.name}?`)
                      && act('grant', `/users/${user.id}/grant`, { method: 'POST', json: { plan: grantPlan } }, 'Pass given.')}
                  >
                    Give pass
                  </button>
                  {user.passes.some((pass) => pass.active) && (
                    <button
                      className="btn btn-danger"
                      disabled={busy !== null}
                      onClick={() => window.confirm(`End every active pass for ${user.email} now? Their unused paid applications are lost.`)
                        && act('end', `/users/${user.id}/end-passes`, { method: 'POST', json: {} }, 'Active passes ended.')}
                    >
                      End active passes
                    </button>
                  )}
                </div>
              </div>

              <div className="section">
                <h3>Runs</h3>
                <RunsTable runs={user.runs} onOpen={onOpenRun} showUser={false} />
              </div>

              <div className="section">
                <h3>Latest applications</h3>
                {user.recentApplications.length ? (
                  <ul className="admin-list">
                    {user.recentApplications.map((app) => (
                      <li key={app.jobId}>
                        <div>
                          <strong>{app.title}</strong>
                          <div className="job-meta">{app.company} · {app.platform === 'indeed' ? 'Indeed' : app.platform === 'adzuna' ? 'Adzuna' : app.platform === 'jora' ? 'Jora' : app.platform === 'external' ? 'Direct website' : 'SEEK'}{app.external ? ' · employer site' : ''}</div>
                        </div>
                        <span className="job-meta nowrap">{when(app.appliedAt)}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="job-meta">None yet.</p>
                )}
              </div>

              {!user.admin && (
                <div className="section admin-danger">
                  <h3>{user.blockedAt ? 'Blocked account' : 'Block account'}</h3>
                  <p className="job-meta">
                    {user.blockedAt
                      ? `Blocked ${when(user.blockedAt)}. It cannot sign in, has no sessions, and is left out of every schedule. Its data is untouched; unblocking restores it as it was.`
                      : 'Signs the account out everywhere, refuses its sign-in, stops any run and leaves it out of every schedule. Its data is kept, so this can be undone.'}
                  </p>
                  <div className="admin-button-row">
                    <button
                      className={`btn ${user.blockedAt ? '' : 'btn-danger'}`}
                      disabled={busy !== null}
                      onClick={() => window.confirm(user.blockedAt ? `Unblock ${user.email}?` : `Block ${user.email}? They are signed out at once and cannot sign in again until unblocked.`)
                        && act('block', `/users/${user.id}/block`, { method: 'POST', json: { blocked: !user.blockedAt } }, user.blockedAt ? 'Account unblocked.' : 'Account blocked.')}
                    >
                      {busy === 'block' ? 'Working…' : user.blockedAt ? 'Unblock account' : 'Block account'}
                    </button>
                  </div>
                </div>
              )}

              {!user.admin && (
                <div className="section admin-danger">
                  <h3>Delete account</h3>
                  <p className="job-meta">Permanently removes the account and everything linked to it: resumes, runs, applications, visit records, and every file on the server including its browser profile. Nothing is kept and nothing can be recovered.</p>
                  <div className="admin-button-row">
                    <input
                      className="input"
                      placeholder={`Type ${user.email} to confirm`}
                      value={confirmEmail}
                      onChange={(event) => setConfirmEmail(event.target.value)}
                    />
                    <button
                      className="btn btn-danger-solid"
                      disabled={busy !== null || confirmEmail.trim().toLowerCase() !== user.email.toLowerCase()}
                      onClick={async () => {
                        setBusy('delete');
                        setError(null);
                        try {
                          await api(`/users/${user.id}`, { method: 'DELETE', json: { confirmEmail } });
                          onChanged();
                          onClose();
                        } catch (reason) {
                          setError((reason as Error).message);
                        } finally {
                          setBusy(null);
                        }
                      }}
                    >
                      Delete account
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </aside>
      {previewingRenewal && user?.renewalOfferPreview && (
        <RenewalOfferPreview name={user.name ?? ''} offer={user.renewalOfferPreview} onClose={() => setPreviewingRenewal(false)} />
      )}
      {runConfirmation && (
        <div className="overlay center" onClick={(event) => { event.stopPropagation(); setRunConfirmation(null); }}>
          <div
            ref={runDialog}
            className="card confirm"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="admin-run-title"
            aria-describedby="admin-run-description"
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setRunConfirmation(null); }
              if (event.key === 'Tab') {
                const buttons = runDialog.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)');
                const first = buttons?.[0], last = buttons?.[buttons.length - 1];
                if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
                else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
              }
            }}
          >
            <h2 id="admin-run-title">{runConfirmation.title}</h2>
            <p id="admin-run-description" className="dim">{runConfirmation.description}</p>
            {runConfirmation.url && <p className="job-meta" style={{ overflowWrap: 'anywhere' }}>{runConfirmation.url}</p>}
            <div className="confirm-actions">
              <button ref={runCancel} type="button" className="btn" onClick={() => setRunConfirmation(null)}>Cancel</button>
              <button type="button" className={`btn ${runConfirmation.kind === 'stop' ? 'btn-danger' : 'primary'}`} onClick={() => void confirmRun()}>{runConfirmation.button}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ all accounts
type UserFilter = 'all' | 'running' | 'paid' | 'free' | 'admin' | 'setup' | 'paused';

function UsersView({ onOpenRun }: { onOpenRun: (run: AdminRun) => void }) {
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<UserFilter>('all');
  const [open, setOpen] = useState<string | null>(null);
  const [emailing, setEmailing] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(() => {
    api<AdminUser[]>('/users').then(setUsers).catch((reason) => setError((reason as Error).message));
  }, []);
  useEffect(() => {
    load();
    const id = window.setInterval(load, 30_000);
    return () => window.clearInterval(id);
  }, [load]);

  const matches: Record<UserFilter, (user: AdminUser) => boolean> = {
    all: () => true,
    running: (user) => user.running,
    paid: (user) => user.plan === 'Essential Pass' || user.plan === 'Active Search' || user.plan === 'Get Owtomated',
    free: (user) => user.plan === 'Free',
    admin: (user) => user.admin,
    setup: (user) => user.setupMissing.length > 0,
    paused: (user) => user.autoApply.paused,
  };
  const labels: Record<UserFilter, string> = {
    all: 'All', running: 'Running', paid: 'Paid', free: 'Free', admin: 'Admins', setup: 'Not set up', paused: 'Auto apply off',
  };
  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (users ?? []).filter(matches[filter]).filter((user) => !q || user.email.toLowerCase().includes(q) || (user.name ?? '').toLowerCase().includes(q));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [users, search, filter]);

  if (error) return <div className="banner banner-bad">{error}</div>;
  if (!users) return <p className="job-meta">Loading…</p>;

  return (
    <div className="admin-stack">
      {notice && <div className="banner" role="status">{notice}</div>}
      <div className="queue-bar">
        <div className="chips">
          {(Object.keys(labels) as UserFilter[]).map((key) => (
            <button key={key} className={`chip ${filter === key ? 'on' : ''}`} onClick={() => setFilter(key)}>
              {labels[key]} <span className="chip-hint">{users.filter(matches[key]).length}</span>
            </button>
          ))}
        </div>
        <input className="input" placeholder="Search name or email" value={search} onChange={(event) => setSearch(event.target.value)} />
      </div>
      <div className="card table-wrap">
        <StackedTable>
          <thead>
            <tr>
              <th>Account</th>
              <th>Plan</th>
              <th>Setup</th>
              <th>Boards</th>
              <th>Auto apply</th>
              <th title="Scheduled start in Sydney time. Busy runs may start later.">Next run (Sydney)</th>
              <th>Applications</th>
              <th>Last run</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((user) => {
              const last = user.lastRun;
              return (
                <tr key={user.id} className="clickable" onClick={() => setOpen(user.id)}>
                  <td>
                    <div className="job-title">
                      {user.name || user.email} {user.admin && <span className="badge info">Admin</span>} {user.blockedAt && <span className="badge bad">Blocked</span>} {user.running && <span className="badge info">Running</span>}
                    </div>
                    <div className="job-meta">{user.email}</div>
                  </td>
                  <td>
                    {user.plan}
                    {!user.admin && <div className="job-meta">{user.allowance.unlimited ? 'Unlimited' : `${user.allowance.freeRemaining + Math.max(0, user.allowance.paidRemaining)} left`}</div>}
                  </td>
                  <td className="nowrap">
                    {user.setupMissing.length ? <span className="badge warn" title={user.setupMissing.join(', ')}>{user.setupMissing.length} left</span> : <span className="badge ok">Done</span>}
                    <button
                      type="button"
                      className="btn btn-small admin-email-button"
                      title={user.emailedAt ? `Draft an email · Last emailed ${when(user.emailedAt)}` : 'Draft an email to this user'}
                      onClick={(event) => { event.stopPropagation(); setEmailing(user.id); }}
                    >
                      Email
                    </button>
                  </td>
                  <td className="nowrap">
                    <span className={`admin-board ${user.boards.seek ? 'on' : ''}`}>SEEK</span>{' '}
                    <span className={`admin-board ${user.boards.indeed ? 'on' : ''}`}>Indeed</span>
                  </td>
                  <td className="nowrap">
                    {user.autoApply.runsPerDay === 0 ? <span className="job-meta">None</span>
                      : user.autoApply.paused ? <span className="badge muted">Off</span>
                      : `${user.autoApply.usedToday} of ${user.autoApply.runsPerDay}`}
                  </td>
                  <td className="nowrap"><NextRun user={user} /></td>
                  <td>
                    <div>{user.applications.total} submitted</div>
                    {user.applications.preparedTotal !== undefined && <div title="Unique jobs with a saved prepared application, including those later submitted, dismissed or failed. This total can overlap with submitted applications.">{user.applications.preparedTotal} prepared total</div>}
                    <div className="job-meta">{user.applications.today} submitted today</div>
                  </td>
                  <td className="nowrap">
                    {last ? when(last.startedAt) : '-'}
                    {last && (
                      <div className="job-meta">
                        {user.running ? 'running' : !last.finishedAt ? '-' : last.exitCode === 0 ? 'finished' : last.exitCode === null ? 'stopped' : 'failed'}
                        {' · '}{runDeviceLabel(last.initiatorDevice, last.trigger)}
                        <div>{last.finishedAt ? 'Took ' : user.running ? 'Elapsed ' : ''}
                          {last.finishedAt || user.running ? duration({ ...last, running: user.running && !last.finishedAt }) : 'Duration not recorded'}
                        </div>
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </StackedTable>
        {!rows.length && <p className="job-meta admin-empty">No accounts match.</p>}
      </div>
      {open && <UserDrawer key={open} userId={open} onClose={() => setOpen(null)} onChanged={load} onOpenRun={onOpenRun} onEmail={setEmailing} />}
      {emailing && (
        <AdminEmailDialog
          key={emailing}
          userId={emailing}
          onClose={() => setEmailing(null)}
          onSent={(to) => { setNotice(`Email sent to ${to}.`); load(); }}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------ every run
function RunsView({ onOpenRun }: { onOpenRun: (run: AdminRun) => void }) {
  const [runs, setRuns] = useState<AdminRun[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<'all' | 'running' | 'failed'>('all');
  const [account, setAccount] = useState('');

  const load = useCallback(() => {
    api<AdminRun[]>('/runs?limit=300').then(setRuns).catch((reason) => setError((reason as Error).message));
  }, []);
  useEffect(() => {
    load();
    const id = window.setInterval(load, 15_000);
    return () => window.clearInterval(id);
  }, [load]);

  if (error) return <div className="banner banner-bad">{error}</div>;
  if (!runs) return <p className="job-meta">Loading…</p>;
  const accounts = [...new Map(runs.map((run) => [run.userId, run.name || run.email])).entries()];
  const shown = runs
    .filter((run) => !account || run.userId === account)
    .filter((run) => status === 'all' || (status === 'running' ? run.running : run.finishedAt && run.exitCode !== 0 && run.exitCode !== null));

  return (
    <div className="admin-stack">
      <div className="queue-bar">
        <div className="chips">
          {(['all', 'running', 'failed'] as const).map((key) => (
            <button key={key} className={`chip ${status === key ? 'on' : ''}`} onClick={() => setStatus(key)}>
              {key === 'all' ? 'All' : key === 'running' ? 'Running' : 'Failed'}
            </button>
          ))}
        </div>
        <select className="input" value={account} onChange={(event) => setAccount(event.target.value)} aria-label="Account">
          <option value="">Every account</option>
          {accounts.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </div>
      <div className="card">
        <RunsTable runs={shown} onOpen={onOpenRun} />
      </div>
    </div>
  );
}

export function AdminPanel() {
  const [view, setView] = useState<'overview' | 'users' | 'runs' | 'visitors' | 'blog' | 'proxies' | 'server' | 'config' | 'simulate'>(() =>
    typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('adminView') === 'simulate' ? 'simulate' : 'overview');
  const [openRun, setOpenRun] = useState<AdminRun | null>(null);
  const labels = { overview: 'Overview', users: 'Users', runs: 'Runs', visitors: 'Visitors', blog: 'Blog', proxies: 'Proxies', server: 'Server', config: 'Config', simulate: 'Simulate' } as const;
  return (
    <div className="admin-page">
      <nav className="admin-nav" aria-label="Admin sections">
        {(Object.keys(labels) as Array<keyof typeof labels>).map((key) => (
          <button key={key} className={view === key ? 'on' : ''} aria-current={view === key ? 'page' : undefined} onClick={() => setView(key)}>
            {labels[key]}
          </button>
        ))}
        <a className="btn" href="/market-research/" target="_blank" rel="noopener">Market research</a>
        <a className="btn" href="/forms">Form testing</a>
      </nav>
      {view === 'overview' && <OverviewView onOpenRun={setOpenRun} />}
      {view === 'users' && <UsersView onOpenRun={setOpenRun} />}
      {view === 'runs' && <RunsView onOpenRun={setOpenRun} />}
      {view === 'visitors' && <VisitorsView />}
      {view === 'blog' && <BlogView />}
      {view === 'proxies' && <ProxiesView />}
      {view === 'server' && <ServerView />}
      {view === 'config' && <EnvView />}
      {view === 'simulate' && <SimulateView />}
      {openRun && <RunLog run={openRun} onClose={() => setOpenRun(null)} />}
    </div>
  );
}
