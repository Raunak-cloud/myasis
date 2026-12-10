import { simulations } from './simulate.js';
import { formAdminAction } from './form-lab.js';
import { adminUserPreferences } from './admin-user-preferences.js';
import { adminAttention, removeAdminAttention, AttentionRemovalError } from './admin-attention.js';
import { listApplicationReviews } from './application-reviews.js';
import { preparedEventsCountSql, preparedRunCount } from './admin-run-counts.js';
import { loadAdminRunProgress } from './admin-run-progress.js';
import { loadAdminRunCosts } from './admin-run-costs.js';
import type { RunCost } from '../src/run-cost.js';
import type { AdminRunProgress } from '../src/admin-run-progress.js';
import { readRunDiagnostics, readRunAttempt } from './run-diagnostics.js';
import { previewAccountAlerts } from './alerts.js';
import { renewalOfferPreviewFor } from './renewal-offer-preview.js';
import { lowMatchesNoticeStatusFor } from './low-matches-notice.js';
import { previewOperatorAlerts } from './operator-alerts.js';
import { homeRoutePort, proxySummary, routeStatus, setHomeRoutePort, setProxy, type RouteStatus } from './route.js';
import { pooledProxyFor, poolEnabled, poolReport, reconcilePool, syncPool } from './proxy-pool.js';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { deleteAccount } from './account-deletion.js';
import { AccountDeletionError } from './account-lifecycle.js';
import { basename, resolve } from 'node:path';
import { getPool, one, query } from './db/index.js';
import { currentUser, type SessionUser } from './auth.js';
import { billingStatus, isAdmin } from './billing.js';
import { adminOverridesFor, entitlementsFor, RUN_TIME_ZONE, setAdminOverrides } from './entitlements.js';
import { changeSchedule, scheduleFor } from './run-schedule.js';
import { indexStore } from './job-index/config.js';
import { JoobleSearchError, searchJooble } from './job-index/jooble.js';
import { applyEnvChanges, envReport, restartDashboard } from './env-settings.js';
import { readServerLogs, serverHealth } from './health.js';
import { pruneAllProfiles } from './profile-prune.js';
import { pruneAllTraces, TRACE_RETENTION_DAYS } from './trace-retention.js';
import { runner, readEnv, writeEnv, MAX_CONCURRENT } from './runner.js';
import { writeConsole, type ConsoleResponse } from './live-console.js';
import { setupStatus } from './setup.js';
import { draftSetupEmail, sendAdminEmail, tailorSetupEmail, adminEmailHistory, validEmailHistoryCursor } from './admin-email.js';
import { readSiteState } from './seek-state.js';
import { sessionFor, stopSignin } from './signin.js';
import { startRun } from './start-run.js';
import {createBonusRun,listBonusRuns,dispatchBonusRuns} from './bonus-runs.js';
import { assignedApplicationModel, assignApplicationModel, ApplicationModelAssignmentError } from './application-model-assignments.js';
import { applicationModelForAccount, applicationModelCredentials } from './application-model-policy.js';
import { isApplicationModel, type ApplicationModel } from '../../seek-bot/src/application-model-catalog.js';
import {approvedRunRepairs} from './approved-run-repairs.js';
import {priorRunRepairMessage} from '../src/priorRunRepair.js';
import { userDir } from './userdata.js';
import { PAID_PLANS, isPassPlanKey } from '../src/pricing.js';
import { runDeviceFromHeaders, type RunDevice } from '../src/run-device.js';
import { clientIp, liveVisitors, ignoreAddress, ignoredAddresses, parseAddress, parseMarket, parseRange, recentVisits, unignoreAddress, visitorReport } from './visits.js';
import { redditCapiHealth } from './reddit-capi.js';
import { blogReport, isBlogWriting, publishWeek, setPostHidden, weekOf } from './blog/index.js';

/**
 * The operator's view of the whole installation: every account, every run,
 * and the controls for them.
 *
 * Every route here is refused unless the signed-in account is an admin, and
 * the check is made on each request — hiding the page is not the rule. Admin
 * actions go through the same paths the rest of the product uses (startRun,
 * the auto-apply switch, billing grants), so an operator cannot put an
 * account into a state the product itself could not produce.
 */

type Send = (body: unknown, status?: number) => void;

/** Local midnight, as the rest of the dashboard counts "today". */
const DAY_START = `(date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1)`;

function planLabel(paid: Awaited<ReturnType<typeof billingStatus>>['paid'], admin: boolean): string {
  if (admin) return 'Admin';
  if (paid.hasActiveIntensivePass) return 'Get Owtomated';
  if (paid.hasActiveJobSearchPass) return 'Active Search';
  if (paid.hasActiveEssentialPass) return 'Essential Pass';
  return 'Free';
}

interface AdminUserRow {
  id: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
  createdAt: string;
  lastLoginAt: string | null;
  /** When an admin blocked the account; null while it may sign in. */
  blockedAt: string | null;
  admin: boolean;
  plan: string;
  allowance: { freeRemaining: number; paidRemaining: number; paidExpiresAt: string | null; unlimited?: boolean };
  setupMissing: string[];
  /** When an operator last emailed this account from here. */
  emailedAt: string | null;
  resumes: number;
  boards: { seek: boolean | null; indeed: boolean | null };
  autoApply: { runsPerDay: number; usedToday: number; paused: boolean; canPause: boolean; nextRunAt: string | null; applicationMode: 'auto' | 'semi-auto' | null };
  /** An operator's per-account overrides for control: how many jobs a run reviews, and how many it may apply to. Null means the plan decides. */
  overrides: { evaluationsPerRun: number | null; maxApplicationsPerRun: number | null };
  applicationModel: ApplicationModel;
  /**
   * Where this account's browsers go out: the loopback port its home tunnel
   * lands on, its proxy (never the password), and what the route is doing now.
   * A proxy, when set, is used instead of the home route.
   */
  route: {
    homePort: number | null;
    proxy: { address: string; username: string } | null;
    /** The address this account holds from the Webshare pool, if any. */
    pooled: string | null;
    status: RouteStatus;
  };
  applications: { total: number; week: number; today: number; preparedTotal: number };
  lastRun: { startedAt: string; finishedAt: string | null; exitCode: number | null; trigger: string; initiatorDevice: RunDevice | null } | null;
  running: boolean;
  signingIn: boolean;
}

async function userRow(user: UserRecord): Promise<AdminUserRow> {
  const [billing, entitlements, overrides, setup, counts, lastRun, lastEmail, schedule, assignedModel] = await Promise.all([
    billingStatus(user.id, user.email),
    entitlementsFor(user.id, user.email),
    adminOverridesFor(user.id),
    // The steps as the account holder sees them, so what the operator reads and emails about matches their screen.
    setupStatus(user.id),
    one<{ resumes: string; total: string; week: string; today: string; prepared_total: string }>(
      `SELECT
         (SELECT count(*) FROM resumes WHERE user_id = $2)::text AS resumes,
         (SELECT count(*) FROM application_reviews WHERE user_id = $2)::text AS prepared_total,
         (SELECT count(*) FROM applications WHERE user_id = $2 AND submitted_by_myasis)::text AS total,
         (SELECT count(*) FROM applications WHERE user_id = $2 AND submitted_by_myasis AND applied_at > now() - interval '7 days')::text AS week,
         (SELECT count(*) FROM applications WHERE user_id = $2 AND submitted_by_myasis AND applied_at >= ${DAY_START})::text AS today`,
      [RUN_TIME_ZONE, user.id],
    ),
    one<{ started_at: Date; finished_at: Date | null; exit_code: number | null; trigger: string; initiator_device: RunDevice | null }>(
      `SELECT started_at, finished_at, exit_code, trigger, initiator_device FROM run_starts WHERE user_id = $1 ORDER BY started_at DESC LIMIT 1`,
      [user.id],
    ),
    one<{ sent_at: Date }>('SELECT sent_at FROM admin_emails WHERE user_id = $1 ORDER BY sent_at DESC LIMIT 1', [user.id]),
    scheduleFor(user.id),
    assignedApplicationModel(user.id),
  ]);
  const admin = isAdmin(user.email);
  const savedModel = admin ? await one<{value:string}>("SELECT value FROM settings WHERE user_id=$1 AND key='APPLICATION_AI_MODEL'", [user.id]) : null;
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatarUrl: user.avatar_url,
    createdAt: new Date(user.created_at).toISOString(),
    lastLoginAt: user.last_login_at ? new Date(user.last_login_at).toISOString() : null,
    blockedAt: user.blocked_at ? new Date(user.blocked_at).toISOString() : null,
    admin,
    plan: planLabel(billing.paid, admin),
    allowance: admin
      ? { freeRemaining: billing.free.remaining, paidRemaining: -1, paidExpiresAt: null }
      : { freeRemaining: billing.free.remaining, paidRemaining: billing.paid.remaining, paidExpiresAt: billing.paid.expiresAt, unlimited: billing.paid.unlimitedApplications },
    setupMissing: setup.checks.filter((check) => check.required && !check.done).map((check) => check.label),
    emailedAt: lastEmail ? new Date(lastEmail.sent_at).toISOString() : null,
    resumes: Number(counts?.resumes ?? 0),
    boards: {
      seek: readSiteState(user.id, 'seek')?.signedIn ?? null,
      indeed: readSiteState(user.id, 'indeed')?.signedIn ?? null,
    },
    autoApply: {
      runsPerDay: entitlements.autoRunsPerDay,
      usedToday: entitlements.autoRunsUsedToday,
      paused: !schedule?.enabled,
      canPause: entitlements.canPauseAutoApply,
      nextRunAt: schedule?.enabled && schedule.next_run_at ? new Date(schedule.next_run_at).toISOString() : null,
      applicationMode: schedule?.application_mode ?? null,
    },
    overrides,
    applicationModel: applicationModelForAccount(savedModel?.value, admin, assignedModel),
    route: {
      homePort: await homeRoutePort(user.id),
      proxy: await proxySummary(user.id),
      pooled: await pooledProxyFor(user.id, false).then((proxy) => (proxy ? `${proxy.host}:${proxy.port}` : null)),
      status: await routeStatus(user.id),
    },
    applications: { total: Number(counts?.total ?? 0), week: Number(counts?.week ?? 0), today: Number(counts?.today ?? 0), preparedTotal: Number(counts?.prepared_total ?? 0) },
    lastRun: lastRun
      ? {
          startedAt: new Date(lastRun.started_at).toISOString(),
          finishedAt: lastRun.finished_at ? new Date(lastRun.finished_at).toISOString() : null,
          exitCode: lastRun.exit_code,
          trigger: lastRun.trigger,
          initiatorDevice: lastRun.initiator_device,
        }
      : null,
    running: runner.stateFor(user.id).running,
    signingIn: Boolean(sessionFor(user.id)),
  };
}

type UserRecord = { id: string; email: string; name: string | null; avatar_url: string | null; created_at: Date; last_login_at: Date | null; blocked_at: Date | null };

async function findUser(id: string): Promise<UserRecord | null> {
  if (!/^\d+$/.test(id)) return null;
  return one<UserRecord>(
    'SELECT id::text AS id, email, name, avatar_url, created_at, last_login_at, blocked_at FROM users WHERE id = $1',
    [id],
  );
}

async function adminUsers(): Promise<AdminUserRow[]> {
  const users = await query<UserRecord>(
    'SELECT id::text AS id, email, name, avatar_url, created_at, last_login_at, blocked_at FROM users ORDER BY created_at DESC',
  );
  const rows: AdminUserRow[] = [];
  // One account at a time: each needs several queries, and the pool is shared with live runs.
  for (const user of users) rows.push(await userRow(user));
  return rows;
}

interface AdminRunRow {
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

async function adminRuns(filter: { userId?: string; limit?: number }): Promise<AdminRunRow[]> {
  const limit = Math.min(500, Math.max(1, filter.limit ?? 150));
  const rows = await query<{
    id: string; user_id: string; email: string; name: string | null; mode: string; trigger: string;
    started_by_email: string | null; started_at: Date; finished_at: Date | null; exit_code: number | null;
    applied: number | null; prepared: string | number; log_file: string | null; initiator_device: RunDevice | null;next_started_at:Date|null;
    health: unknown; bonus: boolean;
  }>(
    `SELECT r.id::text AS id, r.user_id::text AS user_id, u.email, u.name, r.mode, r.trigger,
            s.email AS started_by_email, r.started_at, r.finished_at, r.exit_code, r.applied, r.log_file, r.initiator_device,
            r.health, (r.operator_options->>'bonusRunId' IS NOT NULL) AS bonus,
            ${preparedEventsCountSql} AS prepared,
            (SELECT min(n.started_at) FROM run_starts n WHERE n.user_id=r.user_id AND n.started_at>r.started_at) AS next_started_at
       FROM run_starts r
       JOIN users u ON u.id = r.user_id
       LEFT JOIN users s ON s.id = r.started_by
      WHERE ($1::bigint IS NULL OR r.user_id = $1::bigint)
      ORDER BY r.started_at DESC
      LIMIT $2`,
    [filter.userId && /^\d+$/.test(filter.userId) ? filter.userId : null, limit],
  );
  const runs=rows.map((row) => {
    const currentRunId = runner.runIdFor(row.user_id);
    const state = runner.stateFor(row.user_id);
    const current = !row.finished_at && row.id === currentRunId;
    return {
      id: row.id,
      userId: row.user_id,
      email: row.email,
      name: row.name,
      mode: row.mode,
      trigger: row.trigger,
      startedBy: row.started_by_email,
      initiatorDevice: row.initiator_device,
      startedAt: new Date(row.started_at).toISOString(),
      finishedAt: row.finished_at ? new Date(row.finished_at).toISOString() : null,
      exitCode: row.exit_code,
      applied: row.applied ?? (current ? state.applied : null),
      prepared: preparedRunCount(row.prepared, row.id, currentRunId, state.prepared),
      bonus: row.bonus,
      nextStartedAt:row.next_started_at?new Date(row.next_started_at).toISOString():null,
      hasLog: Boolean(row.log_file),
      logFile: row.log_file,
      health: row.health,
      running: current && state.running,
    };
  });
  const [costs, progress] = await Promise.all([loadAdminRunCosts(runs), loadAdminRunProgress(runs)]);
  return runs.map(({nextStartedAt:_nextStartedAt,logFile:_logFile,health:_health,...run}) =>
    ({ ...run, cost: costs.get(run.id) ?? null, progress: progress.get(run.id) ?? null }));
}

async function adminOverview() {
  const [users, passes, today, week, revenue, errors, runs] = await Promise.all([
    one<{ total: string; new_week: string; active_week: string }>(
      `SELECT count(*)::text AS total,
              count(*) FILTER (WHERE created_at > now() - interval '7 days')::text AS new_week,
              count(*) FILTER (WHERE last_login_at > now() - interval '7 days')::text AS active_week
         FROM users`,
    ),
    query<{ plan_key: string; n: string }>(
      `SELECT p.plan_key, count(DISTINCT g.user_id)::text AS n
         FROM application_credit_grants g JOIN billing_purchases p ON p.id = g.purchase_id
        WHERE (g.expires_at IS NULL OR g.expires_at > now())
          AND g.credits_used < g.credits_total
          AND p.plan_key IN ('essential-pass', 'job-search-pass', 'intensive-pass')
        GROUP BY p.plan_key`,
    ),
    one<{ runs: string; applications: string }>(
      `SELECT (SELECT count(*) FROM run_starts WHERE started_at >= ${DAY_START})::text AS runs,
              (SELECT count(*) FROM applications WHERE submitted_by_myasis AND applied_at >= ${DAY_START})::text AS applications`,
      [RUN_TIME_ZONE],
    ),
    one<{ applications: string }>(
      `SELECT count(*)::text AS applications FROM applications WHERE submitted_by_myasis AND applied_at > now() - interval '7 days'`,
    ),
    one<{ month: string; total: string }>(
      // Live money only. A test-mode purchase has a cs_test_ session id and an admin grant costs nothing; neither is revenue.
      `SELECT COALESCE(sum(amount_paid) FILTER (WHERE paid_at > now() - interval '30 days'), 0)::text AS month,
              COALESCE(sum(amount_paid), 0)::text AS total
         FROM billing_purchases
        WHERE stripe_checkout_session_id LIKE 'cs_live_%'`,
    ),
    one<{ failed: string }>(
      `SELECT count(*)::text AS failed FROM run_starts WHERE started_at >= ${DAY_START} AND exit_code IS NOT NULL AND exit_code <> 0`,
      [RUN_TIME_ZONE],
    ),
    adminRuns({ limit: 40 }),
  ]);
  const byPlan = Object.fromEntries(passes.map((row) => [row.plan_key, Number(row.n)]));
  return {
    users: { total: Number(users?.total ?? 0), newThisWeek: Number(users?.new_week ?? 0), activeThisWeek: Number(users?.active_week ?? 0) },
    passes: { essential: byPlan['essential-pass'] ?? 0, jobSearch: byPlan['job-search-pass'] ?? 0, intensive: byPlan['intensive-pass'] ?? 0 },
    today: { runs: Number(today?.runs ?? 0), applications: Number(today?.applications ?? 0), failedRuns: Number(errors?.failed ?? 0) },
    week: { applications: Number(week?.applications ?? 0) },
    revenueCents: { last30Days: Number(revenue?.month ?? 0), total: Number(revenue?.total ?? 0) },
    capacity: { running: runner.activeCount(), lanes: MAX_CONCURRENT },
    // Ad conversions leave no trace in the product when they stop working, so
    // the panel says whether they are going out and how the last ones landed.
    redditCapi: redditCapiHealth(),
    recentRuns: runs,
  };
}

async function adminUserDetail(id: string) {
  const user = await findUser(id);
  if (!user) return null;
  const [row, passes, runs, applications, preferences, lowMatchesNoticeStatus] = await Promise.all([
    userRow(user),
    query<{ id: string; plan_key: string; amount_paid: number; paid_at: Date; credits_total: number; credits_used: number; expires_at: Date | null; granted: boolean; test: boolean }>(
      `SELECT p.id::text AS id, p.plan_key, p.amount_paid, p.paid_at, g.credits_total, g.credits_used, g.expires_at,
              (p.stripe_checkout_session_id LIKE 'cs_test_%') AS test,
              p.stripe_checkout_session_id LIKE 'admin-grant:%' AS granted
         FROM billing_purchases p JOIN application_credit_grants g ON g.purchase_id = p.id
        WHERE p.user_id = $1 ORDER BY p.paid_at DESC`,
      [id],
    ),
    adminRuns({ userId: id, limit: 25 }),
    query<{ job_id: string; title: string; company: string; platform: string; external: boolean; applied_at: Date }>(
      `SELECT job_id, title, company, platform, external, applied_at FROM applications
        WHERE user_id = $1 AND submitted_by_myasis ORDER BY applied_at DESC LIMIT 15`,
      [id],
    ),
    adminUserPreferences(id, user.email),
    lowMatchesNoticeStatusFor(id),
  ]);
  return {
    ...row,
    preferences,
    lowMatchesNoticeStatus,
    renewalOfferPreview: renewalOfferPreviewFor(user.id),
    passes: passes.map((pass) => ({
      id: pass.id,
      plan: PAID_PLANS[pass.plan_key as keyof typeof PAID_PLANS]?.name ?? pass.plan_key,
      amountPaidCents: pass.amount_paid,
      granted: pass.granted,
      /** Bought in Stripe test mode: no real money moved. */
      test: pass.test,
      paidAt: new Date(pass.paid_at).toISOString(),
      applications: { total: pass.credits_total, used: pass.credits_used },
      // Null unless the pass was ended early: passes are sold without an expiry.
      expiresAt: pass.expires_at ? new Date(pass.expires_at).toISOString() : null,
      active: (!pass.expires_at || new Date(pass.expires_at).getTime() > Date.now())
        && pass.credits_used < pass.credits_total,
    })),
    runs,
    // Not "applications": that name already holds the account's counts.
    recentApplications: applications.map((app) => ({
      jobId: app.job_id,
      title: app.title,
      company: app.company,
      platform: app.platform,
      external: app.external,
      appliedAt: new Date(app.applied_at).toISOString(),
    })),
  };
}

/** A pass given by an operator: the same grant a payment creates, at no charge, marked as a grant. */
async function grantPass(userId: string, planKey: string): Promise<void> {
  if (!isPassPlanKey(planKey)) throw new Error('Unknown pass.');
  const plan = PAID_PLANS[planKey];
  const expiresAt = new Date(Date.now() + plan.durationDays * 86_400_000);
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const purchase = await client.query<{ id: string }>(
      `INSERT INTO billing_purchases (user_id, stripe_checkout_session_id, plan_key, applications_granted, amount_paid, currency, paid_at)
       VALUES ($1, $2, $3, $4, 0, 'aud', now()) RETURNING id`,
      [userId, `admin-grant:${randomUUID()}`, plan.key, plan.applications],
    );
    await client.query(
      `INSERT INTO application_credit_grants (user_id, purchase_id, credits_total, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [userId, purchase.rows[0].id, plan.applications, expiresAt],
    );
    if (plan.employerSiteApplications > 0) {
      await client.query(
        `INSERT INTO employer_site_credit_grants (user_id, purchase_id, credits_total, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [userId, purchase.rows[0].id, plan.employerSiteApplications, expiresAt],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Admins are named in ADMIN_EMAILS in seek-bot/.env, read on every request, so a change applies at once. */
function setAdminEmail(email: string, admin: boolean): void {
  if (process.env.ADMIN_EMAILS !== undefined) {
    throw new Error('Admins are set in the server process environment here, so they cannot be changed from the dashboard.');
  }
  const current = (readEnv().ADMIN_EMAILS ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
  const target = email.trim().toLowerCase();
  const next = admin ? [...new Set([...current, target])] : current.filter((e) => e !== target);
  writeEnv({ ADMIN_EMAILS: next.join(',') });
}

/** Ends whatever the account has going: its run, its sign-in window, and every session it holds. */
async function cutOff(user: UserRecord): Promise<void> {
  if (runner.stateFor(user.id).running) await runner.stop(user.id);
  if (sessionFor(user.id)) await stopSignin(user.id);
  await query('DELETE FROM sessions WHERE user_id = $1', [user.id]);
}

/**
 * Blocks or unblocks an account.
 *
 * A block keeps the row — so the same email cannot simply sign up again —
 * and takes away everything else: sessions end now, sign-in is refused, and
 * the schedule and the evening email leave the account out. Its data stays,
 * so an unblock puts it back exactly as it was.
 */
async function setBlocked(user: UserRecord, blocked: boolean): Promise<void> {
  if (blocked) await cutOff(user);
  await query('UPDATE users SET blocked_at = $2 WHERE id = $1', [user.id, blocked ? new Date() : null]);
}

/** A saved run log, or the live lines of a run still going. */
async function runLog(runId: string): Promise<{ lines: Array<{ stream: string; text: string; ts: string }>; live: boolean; userId: string } | null> {
  if (!/^\d+$/.test(runId)) return null;
  const run = await one<{ user_id: string; log_file: string | null; finished_at: Date | null }>(
    'SELECT user_id::text AS user_id, log_file, finished_at FROM run_starts WHERE id = $1',
    [runId],
  );
  if (!run) return null;
  const live = !run.finished_at && runner.stateFor(run.user_id).running && runner.runIdFor(run.user_id) === runId;
  {
    const path = resolve(userDir(run.user_id), 'run-logs', basename(run.log_file ?? `${runId}.jsonl`));
    if (existsSync(path)) {
      const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      }).filter(Boolean);
      return { lines, live, userId: run.user_id };
    }
  }
  if (live) {
    return { lines: runner.backlog(run.user_id, 0), live: true, userId: run.user_id };
  }
  return { lines: [], live: false, userId: run.user_id };
}

/**
 * Every /api/admin/* request. Returns false when the route is not one of
 * these, so the caller can fall through to its own 404.
 */
export async function handleAdminRequest(
  req: {
    method?: string;
    headers?: Record<string, string | string[] | undefined>;
    socket?: { remoteAddress?: string };
    on: (event: string, fn: (...args: any[]) => void) => void;
  },
  res: ConsoleResponse & { writeHead: (status: number, headers: Record<string, string>) => void; on?: (event:string, listener:()=>void)=>unknown },
  url: URL,
  send: Send,
  readBody: () => Promise<any>,
): Promise<void> {
  const actor: SessionUser | null = await currentUser(req.headers?.cookie as string | undefined);
  if (!actor) return send({ error: 'Sign in required.' }, 401);
  if (!isAdmin(actor.email)) return send({ error: 'Admins only.' }, 403);

  const path = url.pathname.replace(/^\/api\/admin/, '');
  const method = req.method ?? 'GET';
  let match: RegExpMatchArray | null;

  try {
    if (path === '/job-index/jooble') {
      const apiKey = (process.env.JOOBLE_API_KEY ?? readEnv().JOOBLE_API_KEY ?? '').trim();
      if (method === 'GET') return send({ configured: Boolean(apiKey) });
      if (method !== 'POST') return send({ error: 'Method not allowed.' }, 405);
      if (!apiKey) return send({ error: 'Add the Australian Jooble API key under Admin → Config → Job discovery.' }, 503);
      try {
        return send(await searchJooble(apiKey, await readBody()));
      } catch (error) {
        if (error instanceof JoobleSearchError) return send({ error: error.message }, error.status);
        throw error;
      }
    }
    if (path === '/job-index' || path.startsWith('/job-index/')) {
      const store=indexStore();
      if(!store)return send({error:'Connect Neon in Admin → Config → Job discovery.'},503);
      if(path==='/job-index'&&method==='GET')return send(await store.search(url.searchParams));
      if(path==='/job-index/status'&&method==='GET')return send(await store.status());
      if(path==='/job-index/control'&&method==='POST') {
        const body=await readBody();if(typeof body?.enabled!=='boolean')return send({error:'Choose Resume or Pause.'},400);
        await store.setEnabled(actor.id,body.enabled);return send({ok:true});
      }
      return send({error:'Unknown job-index action.'},404);
    }
    if (path === '/forms' || path.startsWith('/forms/')) {
      const result = await formAdminAction(actor, path, method, method === 'POST' ? await readBody() : {});
      return send(result.body, result.status);
    }
    if (path === '/overview' && method === 'GET') return send(await adminOverview());
    if (path === '/users' && method === 'GET') return send(await adminUsers());
    if (path === '/runs' && method === 'GET') {
      return send(await adminRuns({ userId: url.searchParams.get('user') ?? undefined, limit: Number(url.searchParams.get('limit') ?? 150) }));
    }

    if (path === '/env' && method === 'GET') return send(envReport());
    if (path === '/simulations' && method === 'GET') return send({ simulations: simulations() });
    if (path === '/alerts-preview' && method === 'GET') return send(await previewAccountAlerts());
    if (path === '/ops-alerts-preview' && method === 'GET') return send(await previewOperatorAlerts());

    if (path === '/blog' && method === 'GET') return send(await blogReport());
    if (path === '/blog/write' && method === 'POST') {
      const body = await readBody();
      if (['replace', 'additional'].some((key) => body?.[key] !== undefined && typeof body[key] !== 'boolean')) {
        return send({ error: 'replace and additional must be booleans.' }, 400);
      }
      if (body?.additional === true && body?.replace === true) return send({ error: 'Choose either rewrite or add another blog.' }, 400);
      const report = await blogReport();
      if (isBlogWriting()) return send({ error: 'A post is already being written.' }, 409);
      if (!report.configured) return send({ error: 'Add a Gemini API key under Config → Weekly blog first.' }, 400);
      if (!body?.additional && !body?.replace && report.posts.some((post) => post.week === report.currentWeek && post.kind === 'weekly')) {
        return send({ error: 'This week already has a brief. Use Add another blog for a separate post.' }, 409);
      }
      // Minutes of work: started here and followed from the report, which shows it writing.
      void publishWeek(weekOf().week, { replace: body?.replace === true, additional: body?.additional === true });
      return send({ ok: true, started: true }, 202);
    }
    if ((match = path.match(/^\/blog\/(\d+)$/)) && method === 'PATCH') {
      const body = await readBody();
      if (typeof body?.hidden !== 'boolean') return send({ error: 'Send { hidden: true | false }.' }, 400);
      return (await setPostHidden(match[1], body.hidden)) ? send(await blogReport()) : send({ error: 'No such post.' }, 404);
    }

    if (path === '/proxies' && method === 'GET') return send(await poolReport());
    if (path === '/proxies/sync' && method === 'POST') {
      if (!poolEnabled()) return send({ error: 'Add a Webshare API key in Config first.' }, 400);
      try {
        await syncPool();
      } catch (error) {
        return send({ error: (error as Error).message }, 502);
      }
      return send(await poolReport());
    }

    if (path === '/env' && method === 'POST') {
      const body = await readBody();
      const changes = body?.changes;
      if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return send({ error: 'Send the changes as an object.' }, 400);
      if (Object.keys(changes).length > 200) return send({ error: 'Too many changes at once.' }, 400);
      try {
        const applied = applyEnvChanges(changes, actor.email);
        // A new Webshare key or country list is acted on now, not at the next quarter-hour.
        if ('WEBSHARE_API_KEY' in changes || 'PROXY_POOL_COUNTRIES' in changes) void syncPool().catch(() => {});
        return send({ ok: true, ...applied });
      } catch (error) {
        return send({ error: (error as Error).message }, 400);
      }
    }

    if (path === '/env/restart' && method === 'POST') {
      const result = restartDashboard(actor.email);
      return result.ok ? send({ ok: true }) : send({ error: result.error }, 409);
    }

    if (path === '/health' && method === 'GET') return send(await serverHealth());

    if (path === '/health/logs' && method === 'GET') {
      const lines = Math.max(20, Math.min(1000, Number(url.searchParams.get('lines') ?? 200) || 200));
      return send({ lines: await readServerLogs(lines) });
    }

    if (path === '/health/prune' && method === 'POST') {
      // The same daily cleanups, on demand, for an operator watching the disk fill.
      const profiles = pruneAllProfiles();
      const traces = pruneAllTraces();
      return send({ ok: true, profiles, traces, traceRetentionDays: TRACE_RETENTION_DAYS });
    }

    if (path === '/visitors/live' && method === 'GET') return send(await liveVisitors());

    if (path === '/visitors' && method === 'GET') {
      // Who has been looking at the site, from where, and for how long.
      const scope = {
        range: parseRange(url.searchParams.get('range')),
        market: parseMarket(url.searchParams.get('market')),
      };
      const [report, recent, ignored] = await Promise.all([visitorReport(scope), recentVisits(scope), ignoredAddresses()]);
      // The operator's own address, so it can be ignored in one click.
      return send({ ...report, recent, ignored, yourAddress: clientIp(req) });
    }

    if (path === '/visitors/ignored' && method === 'POST') {
      const body = await readBody();
      const ip = parseAddress(body?.ip);
      if (!ip) return send({ error: 'Enter a valid IP address.' }, 400);
      await ignoreAddress(ip, typeof body?.note === 'string' ? body.note : null);
      return send({ ok: true, ignored: await ignoredAddresses() });
    }

    if ((match = path.match(/^\/visitors\/ignored\/([0-9A-Fa-f.:]+)$/)) && method === 'DELETE') {
      const ip = parseAddress(match[1]);
      if (!ip) return send({ error: 'Enter a valid IP address.' }, 400);
      await unignoreAddress(ip);
      return send({ ok: true, ignored: await ignoredAddresses() });
    }

    if ((match = path.match(/^\/runs\/(\d+)\/diagnostics$/)) && method === 'GET') {
      const log = await runLog(match[1]);
      if(!log)return send({error:'No such run.'},404);
      const run=await one<{operator_options:any}>('SELECT operator_options FROM run_starts WHERE id=$1 AND user_id=$2',[match[1],log.userId]);
      return send({...readRunDiagnostics(match[1],userDir(log.userId),log.lines),priorRunRepair:run?.operator_options?.priorRunRepair??null,live:log.live});
    }
    if ((match = path.match(/^\/runs\/(\d+)\/attempts\/([a-f0-9-]+)$/i)) && method === 'GET') {
      const owner = await one<{ user_id: string }>('SELECT user_id::text AS user_id FROM run_starts WHERE id=$1', [match[1]]);
      const trace = owner ? readRunAttempt(match[1], userDir(owner.user_id), match[2]) : null;
      return trace ? send(trace) : send({ error: 'No saved attempt for this run.' }, 404);
    }
    if ((match = path.match(/^\/runs\/(\d+)\/log$/)) && method === 'GET') {
      const log = await runLog(match[1]);
      return log ? send(log) : send({ error: 'No such run.' }, 404);
    }

    if ((match = path.match(/^\/users\/(\d+)\/stream$/)) && method === 'GET') {
      // The original run console, available only inside the operator API.
      const userId = match[1];
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      for (const line of runner.backlog(userId, 0)) writeConsole(res, `data: ${JSON.stringify(line)}\n\n`);
      const unsubscribe = runner.subscribe(userId, (line) => writeConsole(res, `data: ${JSON.stringify(line)}\n\n`));
      const ping = setInterval(() => writeConsole(res, ': ping\n\n'), 25_000);
      (res.on ? res.on.bind(res) : req.on.bind(req))('close', () => {
        clearInterval(ping);
        unsubscribe();
      });
      return;
    }

    if (!(match = path.match(/^\/users\/(\d+)(?:\/([a-z-]+))?$/))) return send({ error: 'Unknown admin route.' }, 404);
    const target = await findUser(match[1]);
    if (!target) return send({ error: 'No such account.' }, 404);
    const action = match[2] ?? '';
    const self = target.id === actor.id;

    if (!action && method === 'GET') return send(await adminUserDetail(target.id));
    if(action==='bonus-runs'&&method==='GET')return send({runs:await listBonusRuns(target.id)});
    if(action==='repair-preview'&&method==='GET')return send({applications:await approvedRunRepairs(target.id)});
    if (action === 'dashboard' && method === 'GET') {
      const [attention, applications] = await Promise.all([adminAttention(target.id), listApplicationReviews(target.id)]);
      return send({userId:target.id,email:target.email,attention,applications});
    }
    if (action === 'attention' && method === 'DELETE') {
      return send(await removeAdminAttention(actor.id, target.id, await readBody()));
    }
    if (action === 'email' && method === 'GET') return send(await draftSetupEmail(target, actor));
    if (action === 'email-history' && method === 'GET') {
      const before = url.searchParams.get('before') ?? undefined;
      if (before !== undefined && !validEmailHistoryCursor(before)) return send({ error: 'Invalid email history cursor.' }, 400);
      return send(await adminEmailHistory(target.id, before));
    }

    if (method === 'DELETE' && !action) {
      const body = await readBody();
      if (self) return send({ error: 'You cannot delete your own account here.' }, 400);
      if (isAdmin(target.email)) return send({ error: 'Remove admin access before deleting an admin account.' }, 400);
      if (String(body?.confirmEmail ?? '').trim().toLowerCase() !== target.email.toLowerCase()) {
        return send({ error: 'Type the account email exactly to confirm.' }, 400);
      }
      await deleteAccount(target);
      return send({ ok: true });
    }

    if (method !== 'POST') return send({ error: 'Unknown admin route.' }, 404);
    const body = await readBody();

    switch (action) {
      case 'application-model': {
        if (!isApplicationModel(body?.model)) return send({ error: 'Choose Celeris or MiniMax.' }, 400);
        try {
          applicationModelCredentials(body.model, { ...readEnv(), ...process.env });
          await assignApplicationModel(actor.id, target.id, body.model);
        } catch (error) {
          return send({ error: (error as Error).message }, error instanceof ApplicationModelAssignmentError ? error.status : 400);
        }
        return send({ ok: true, user: await userRow(target) });
      }
      case 'limits': {
        const hasEvaluations = Object.prototype.hasOwnProperty.call(body ?? {}, 'evaluationsPerRun');
        const hasMaxApps = Object.prototype.hasOwnProperty.call(body ?? {}, 'maxApplicationsPerRun');
        const hasHomeRoute = Object.prototype.hasOwnProperty.call(body ?? {}, 'homeRoutePort');
        const hasProxy = Object.prototype.hasOwnProperty.call(body ?? {}, 'proxy');
        if (!hasEvaluations && !hasMaxApps && !hasHomeRoute && !hasProxy) return send({ error: 'Set at least one account override to change.' }, 400);
        if (hasHomeRoute && body.homeRoutePort !== null && !(Number.isInteger(body.homeRoutePort) && body.homeRoutePort >= 1024 && body.homeRoutePort <= 65535)) {
          return send({ error: 'The home route port must be a whole number from 1024 to 65535, or empty for none.' }, 400);
        }
        if (hasProxy && body.proxy !== null && typeof body.proxy !== 'string') return send({ error: 'The proxy must be text, or null for none.' }, 400);
        if (hasProxy) {
          const refused = await setProxy(target.id, body.proxy);
          if (refused) return send({ error: refused }, 400);
        }
        if (hasHomeRoute) await setHomeRoutePort(target.id, body.homeRoutePort);
        const invalid = (value: unknown) => value !== null && (typeof value !== 'number' || !Number.isFinite(value) || value < 1);
        if (hasEvaluations && invalid(body.evaluationsPerRun)) {
          return send({ error: 'Jobs reviewed per run must be a positive number, or null to use the plan default.' }, 400);
        }
        if (hasMaxApps && invalid(body.maxApplicationsPerRun)) {
          return send({ error: 'Applications per run must be a positive number, or null to use the plan default.' }, 400);
        }
        await setAdminOverrides(target.id, {
          ...(hasEvaluations ? { evaluationsPerRun: body.evaluationsPerRun } : {}),
          ...(hasMaxApps ? { maxApplicationsPerRun: body.maxApplicationsPerRun } : {}),
        }, { targetIsAdmin: isAdmin(target.email) });
        return send({ ok: true, user: await userRow(target) });
      }
      case 'auto-apply': {
        if (typeof body?.enabled !== 'boolean') return send({ error: 'Say whether automatic runs should be on or off.' }, 400);
        const schedule = await scheduleFor(target.id);
        const entitlement = await entitlementsFor(target.id, target.email);
        await changeSchedule(target.id, body.enabled, schedule?.application_mode ?? 'auto', entitlement.autoRunsPerDay);
        if (!body.enabled) await runner.stop(target.id);
        return send({ ok: true, user: await userRow(target) });
      }
      case 'run': {
        const schedule = await scheduleFor(target.id);
        const result = await startRun({
          userId: target.id,
          email: target.email,
          mode: 'live',
          applicationMode: body?.applicationMode ?? schedule?.application_mode ?? 'auto',
          approvals: body?.approvals,
          repairPriorRuns: body?.repairPriorRuns,
          requirePriorRunRepair:body?.repairOnly,
          trigger: 'admin',
          startedBy: actor.id,
          initiatorDevice: runDeviceFromHeaders(req.headers ?? {}),
          clientOverrides: body?.settings,
          scope: body?.scope,
          jobIds: body?.jobIds,
          externalUrl: body?.externalUrl,
          oneTime: body?.oneTime,
        });
        return result.ok ? send({ ok: true, user: await userRow(target),priorRunRepair:result.priorRunRepair??null,
          notice:result.priorRunRepair?priorRunRepairMessage(result.priorRunRepair.count):null }) : send({ error: result.error }, result.status);
      }
      case 'bonus-run': {
        if(typeof body?.requestId!=='string')return send({error:'A bonus run request ID is required.'},400);
        try{
          const id=await createBonusRun(target.id,actor.id,body?.options,body.requestId);
          void dispatchBonusRuns().catch(error=>console.error('Bonus run dispatch failed:',(error as Error).message));
          return send({ok:true,id,runs:await listBonusRuns(target.id)});
        }catch(error){return send({error:(error as Error).message},400);}
      }
      case 'email-draft': {
        const result = await tailorSetupEmail(target, actor, String(body?.instruction ?? ''));
        return result.ok ? send(result) : send({ error: result.error }, result.status);
      }
      case 'email': {
        const result = await sendAdminEmail(target, actor, String(body?.subject ?? ''), String(body?.body ?? ''));
        return result.ok ? send({ ok: true, user: await userRow(target) }) : send({ error: result.error }, result.status);
      }
      case 'stop': {
        const result = await runner.stop(target.id);
        return result.ok ? send({ ok: true }) : send({ error: result.error }, 409);
      }
      case 'grant': {
        if (!isPassPlanKey(body?.plan)) return send({ error: 'Choose a pass to give.' }, 400);
        await grantPass(target.id, body.plan);
        // A pass given is a pass paid for, as far as the account's address goes.
        await reconcilePool().catch((error) => console.warn(`[proxy-pool] reconcile failed: ${(error as Error).message}`));
        return send({ ok: true, user: await adminUserDetail(target.id) });
      }
      case 'end-passes': {
        await query('UPDATE application_credit_grants SET expires_at = now() WHERE user_id = $1 AND (expires_at IS NULL OR expires_at > now())', [target.id]);
        await reconcilePool().catch((error) => console.warn(`[proxy-pool] reconcile failed: ${(error as Error).message}`));
        return send({ ok: true, user: await adminUserDetail(target.id) });
      }
      case 'sign-out': {
        const removed = await query('DELETE FROM sessions WHERE user_id = $1 RETURNING token', [target.id]);
        return send({ ok: true, sessions: removed.length });
      }
      case 'block': {
        if (typeof body?.blocked !== 'boolean') return send({ error: 'Say whether the account should be blocked.' }, 400);
        if (self) return send({ error: 'You cannot block your own account.' }, 400);
        if (isAdmin(target.email)) return send({ error: 'Remove admin access before blocking an admin account.' }, 400);
        await setBlocked(target, body.blocked);
        return send({ ok: true, user: await adminUserDetail(target.id) });
      }
      case 'admin': {
        if (typeof body?.admin !== 'boolean') return send({ error: 'Say whether this account should be an admin.' }, 400);
        if (self && !body.admin) return send({ error: 'You cannot remove your own admin access.' }, 400);
        setAdminEmail(target.email, body.admin);
        return send({ ok: true, user: await adminUserDetail(target.id) });
      }
      default:
        return send({ error: 'Unknown admin action.' }, 404);
    }
  } catch (error) {
    return send({ error: (error as Error).message }, error instanceof AccountDeletionError || error instanceof AttentionRemovalError ? error.status : 500);
  }
}
