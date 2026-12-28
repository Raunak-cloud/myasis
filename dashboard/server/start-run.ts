import { type ApplicationModel } from '../../seek-bot/src/application-model-catalog.js';
import { validOperatorApplicationBudget, type OperatorApplicationBudget } from './operator-application-budget.js';
import { EMPLOYER_SOURCES, isEmployerSource } from '../../seek-bot/src/employer-source-config.js';
import { runner, readEnv, type RunMode } from './runner.js';
import { adzunaConfigured } from '../../seek-bot/src/adzuna-config.js';
import { runSettingsSnapshotForUser, USER_SETTABLE_SETTINGS_KEYS, DAILY_APPLICATION_CAP_CHOSEN } from './settings.js';
import {
  billingStatus,
  isAdmin,
  type BillingStatus,
} from './billing.js';
import {
  applyRunPolicy,
  PLATFORMS_CHOSEN_KEY,
  EMPLOYER_SOURCES_CHOSEN_KEY,
  discardRunStart,
  entitlementsFor,
  recordRunStart,
  mayEditRunSetting,
  type Entitlements,
} from './entitlements.js';
import { listResumes } from './files.js';
import { checkSignin, waitForSigninChecks } from './seek-check.js';
import { sessionFor, stopSignin } from './signin.js';
import { externalSubmittedToday, submittedToday } from './today.js';
import { readSiteState } from './seek-state.js';
import { browserRoute, describeRoute } from './route.js';
import { releaseFreeProxy } from './proxy-pool.js';
import { query } from './db/index.js';
import { standaloneEmployerForm, validateExternalJobUrl } from './external-job-url.js';
import { employerApplicationAllowance } from './employer-site-access.js';
import { applyJobSourceAccess, availableJobSources, jobSourceSettingsError } from './job-sources.js';
import {employerApplicationsEnabled} from '../src/employer-applications.js';
import { loadProfile } from './profile.js';
import { annualSalaryAmount, EXPECTED_SALARY_REQUIRED } from '../src/salary.js';
import type { RunDevice } from '../src/run-device.js';
import { applicationsForConfirmation, claimApplicationReviews, pendingReviewKeys, releaseApplicationReviews, reviewSelection, ApplicationReviewError } from './application-reviews.js';
import type { PreparedApplication } from '../../seek-bot/src/application-review-types.js';
import { isExternalApplicationUrl, jobBoardForUrl, nativeBoardPosting } from '../../seek-bot/src/job-board-url.js';
import { validateCoverLetterInstructions } from '../../seek-bot/src/cover-letter-policy.js';
import { gmailAccess } from './gmail-access.js';
import { scheduledStart } from './run-schedule.js';
import { dailyApplicationLimit, USER_RUN_LIMITS } from '../../seek-bot/src/run-limits.js';
import { targetedSeekRetryJobs } from './targeted-retry-jobs.js';
import { targetedIndeedRetryJobs } from './targeted-retry-indeed.js';
import { VIP_RUN_PLAN, SPONSORED_EMPLOYER_SITES_PER_DAY, sponsoredRunAllowance, sponsoredRunEntitlements } from './operator-run-plan.js';
import { discoverySeeds } from '../../seek-bot/src/discovery-seeds.js';
import {approvedRunRepairs} from './approved-run-repairs.js';
import type {PriorRunRepair} from '../src/priorRunRepair.js';
import {bonusRunForStart,bindBonusRun} from './bonus-runs.js';
import {bonusRunAllowance,bonusSalaryFloor} from './bonus-run-policy.js';

const BOARD_NAMES: Record<string, string> = { seek: 'SEEK', indeed: 'Indeed' };
const listNames = (boards: string[]) => boards.map((board) => BOARD_NAMES[board] ?? board).join(' and ');

/**
 * The one way a run starts.
 *
 * A run can begin two ways — a person presses start, or the scheduler fires —
 * and both have to apply the same rules: the account's own saved settings,
 * its entitlement to employer-site applications, its allowance, and the
 * deduction when an application actually lands. Those rules used to live
 * inside the HTTP handler, which meant the scheduler either duplicated them
 * or quietly skipped them. Neither is acceptable for something that submits
 * real applications under a candidate's name, so both callers come here.
 */

type StartRunOutcome =
  | { ok: true; mode: RunMode; priorRunRepair?:PriorRunRepair }
  | { ok: false; status: number; error: string };

interface StartRunRequest {
  /** Private dispatcher only. The recorded administrator grant is authoritative. */
  bonusRunId?:string;
  userId: string;
  email?: string | null;
  mode: RunMode;
  applicationMode?: 'auto' | 'semi-auto';
  scheduleGeneration?: number;
  approvals?: unknown;
  /** Admin opt-in: retry the latest provably unsent approved batch first. */
  repairPriorRuns?: boolean;
  /** A support retry must never fall back to discovering unapproved jobs. */
  requirePriorRunRepair?: boolean;
  /** Internal repair consumer only; never accepted by a public route. */
  repairCaseId?: string;
  repairJob?: import('../../seek-bot/src/types.js').JobListing;
  /**
   * Who asked: the account holder, the scheduler, or an admin acting for the
   * account. An admin's run follows the account's plan exactly as a scheduled
   * run does, and does not use up one of the account's scheduled runs.
   */
  trigger: 'manual' | 'auto' | 'admin' | 'onboarding';
  /** The admin who started it, for the record. */
  startedBy?: string | null;
  /** Browser device that initiated the request; absent for scheduler/CLI starts. */
  initiatorDevice?: RunDevice | null;
  /**
   * Settings posted with the request: by the account holder, or by an admin
   * narrowing a run for the account (run-account.mjs). Ignored for scheduled runs.
   */
  clientOverrides?: Record<string, unknown>;
  /** Limit the run to one kind of application. Honoured only for accounts entitled to it. */
  scope?: unknown;
  /** Admin diagnostic retries, still subject to normal eligibility and limits. */
  jobIds?: unknown;
  /** One exact public job page supplied by an administrator. */
  externalUrl?: unknown;
  /** Explicit operator exception, resolved for this run only; never saved as account settings. */
  oneTime?: { plan?: 'intensive-pass'; seedSeekJobs?: unknown; allowMissingSalary?: boolean; maxApplications?: number; maxEvaluations?: number; applicationModel?: ApplicationModel; applicationBudget?: OperatorApplicationBudget; includeSavedChoices?: boolean };
}

type Refusal = Extract<StartRunOutcome, { ok: false }>;

/** Operator retries keep the same frozen draft, prepaid credit and audit trail. */
export function confirmationStartRefusal(trigger: StartRunRequest['trigger'], mode: RunMode,
  applicationMode: StartRunRequest['applicationMode'], verifiedOperator: boolean): Refusal | null {
  if (trigger === 'admin' && !verifiedOperator) return { ok: false, status: 403, error: 'An active administrator is required to retry an approved application.' };
  return (trigger !== 'manual' && trigger !== 'admin') || mode !== 'live' || applicationMode === 'semi-auto'
    ? { ok: false, status: 400, error: 'Confirmed applications must be submitted from the review list.' } : null;
}

export function expectedSalaryRefusal(profile: { expectedSalary: string }): Refusal | null {
  return annualSalaryAmount(profile.expectedSalary) === null
    ? { ok: false, status: 400, error: EXPECTED_SALARY_REQUIRED }
    : null;
}

/** Every plan can expose Start; the separate daily quota still applies. */
export function manualRunRefusal(entitlements: Pick<Entitlements, 'manualRuns' | 'firstRunRequired'>): Refusal | null {
  if (!entitlements.manualRuns && !entitlements.firstRunRequired) {
    return { ok: false, status: 403, error: 'This account cannot start an application run.' };
  }
  return null;
}

export function runControlRefusal(trigger: StartRunRequest['trigger'], entitlements: Pick<Entitlements, 'tier' | 'autoRunsUsedToday' | 'autoRunsPerDay'>, approvalOnly = false): Refusal | null {
  if (trigger === 'manual' && entitlements.tier !== 'admin' && !approvalOnly) return { ok: false, status: 403, error: 'Press Start to enable your scheduled Auto apply or Semi auto runs.' };
  return null;
}

/** A live run needs at least one application left to spend. The free allowance is given once, so there is nothing to wait for. */
export function allowanceRefusal(allowance: Pick<BillingStatus, 'totalRemaining'>): Refusal | null {
  return allowance.totalRemaining < 1
    ? { ok: false, status: 402, error: 'No application credits remain. Choose a pass to keep applying.' }
    : null;
}

/**
 * One start per account at a time.
 *
 * Preparing a run closes any browser left on the account's profile. Before
 * this claim, a second Start (a double click, or the scheduler and a person
 * together) reached that clean-up while the first run's browser was open,
 * closed it, and was then refused as "already in progress".
 */
export async function startRun(request: StartRunRequest): Promise<StartRunOutcome> {
  if (request.trigger === 'auto' && (!Number.isInteger(request.scheduleGeneration) || !request.applicationMode)) {
    return { ok: false, status: 403, error: 'An active user-enabled schedule is required.' };
  }
  if (!await runner.claimStart(request.userId)) {
    return { ok: false, status: 409, error: runner.inUse(request.userId)
      ? 'A run is already starting or in progress for this account.'
      : 'The server is busy with other runs. Scheduled runs stay queued until a slot is available.' };
  }
  try {
    return await prepareAndStart(request);
  } finally {
    await runner.releaseStart(request.userId);
  }
}

async function prepareAndStart(request: StartRunRequest): Promise<StartRunOutcome> {
  const { userId, email, mode, trigger } = request;
  let bonus:Awaited<ReturnType<typeof bonusRunForStart>>|undefined;
  if(request.bonusRunId){
    if(trigger!=='admin'||mode!=='live'||request.oneTime||request.approvals||request.clientOverrides||request.jobIds||request.externalUrl||request.repairPriorRuns||request.scope)
      return {ok:false,status:403,error:'Bonus runs use their recorded administrator settings and the customer’s saved preferences.'};
    try{bonus=await bonusRunForStart(request.bonusRunId,userId,request.startedBy);}
    catch(error){return {ok:false,status:403,error:(error as Error).message};}
    request={...request,applicationMode:bonus.application_mode};
  }
  let priorRunRepair:PriorRunRepair|undefined;
  if(request.requirePriorRunRepair!==undefined&&typeof request.requirePriorRunRepair!=='boolean')return {ok:false,status:400,error:'Invalid repair-only option.'};
  if(request.requirePriorRunRepair&&!request.repairPriorRuns)return {ok:false,status:400,error:'A repair-only run requires prior-run recovery.'};
  if(request.repairPriorRuns!==undefined&&typeof request.repairPriorRuns!=='boolean')return {ok:false,status:400,error:'Choose whether to repair prior approved applications.'};
  if(request.repairPriorRuns){
    const actor=request.startedBy?await query<{email:string}>('SELECT email FROM users WHERE id=$1 AND blocked_at IS NULL',[request.startedBy]):[];
    if(trigger!=='admin'||mode!=='live'||!isAdmin(actor[0]?.email))return {ok:false,status:403,error:'Only an administrator can start prior-run recovery.'};
    if(request.approvals!==undefined||request.jobIds!==undefined||request.externalUrl!==undefined||request.oneTime!==undefined||request.scope!==undefined)return {ok:false,status:400,error:'Prior-run recovery cannot be combined with another targeted run.'};
    const repairs=await approvedRunRepairs(userId);
    if(!repairs.length&&request.requirePriorRunRepair)return {ok:false,status:409,error:'No safely retryable approved applications were found. No search or submission was started.'};
    if(repairs.length){
      priorRunRepair={count:repairs.length,sourceRunIds:[...new Set(repairs.map(x=>x.sourceRunId))]};
      request={...request,applicationMode:'auto',approvals:repairs.map(({id,revision,retry})=>({id,revision,retry}))};
    }
  }
  if (request.repairCaseId && (userId !== '1' || trigger !== 'admin' || request.startedBy !== '1' || mode !== 'live')) return {ok:false,status:403,error:'Invalid admin repair retry.'};
  if (request.repairJob && !request.repairCaseId) return {ok:false,status:403,error:'A repair job requires its validated case.'};
  const admin = isAdmin(email);
  // Reject malformed sources and admin-only controls before loading account facts.
  // Source eligibility itself is checked against the current pass below.
  const invalidSettings = jobSourceSettingsError(request.clientOverrides ?? {}, admin, true, adzunaConfigured({ ...readEnv(), ...process.env }));
  if (invalidSettings) return { ok: false, ...invalidSettings };
  let borrowFreeProxy = false;
  let entitlements = await entitlementsFor(userId, email);
  const controlRefused = runControlRefusal(trigger, entitlements, request.approvals !== undefined);
  if (controlRefused) return controlRefused;
  if (request.applicationMode !== undefined && !['auto', 'semi-auto'].includes(request.applicationMode)) return { ok: false, status: 400, error: 'Choose Auto apply or Semi auto.' };
  try {
    if (request.clientOverrides?.COVER_LETTER_INSTRUCTIONS !== undefined) validateCoverLetterInstructions(request.clientOverrides.COVER_LETTER_INSTRUCTIONS);
  } catch (error) { return { ok: false, status: 400, error: (error as Error).message }; }
  if (request.approvals !== undefined) {
    let operatorConfirmed = false;
    if (trigger === 'admin' && request.startedBy) {
      const actor = await query<{ email: string }>('SELECT email FROM users WHERE id=$1 AND blocked_at IS NULL', [request.startedBy]);
      operatorConfirmed = isAdmin(actor[0]?.email);
    }
    const refused = confirmationStartRefusal(trigger, mode, request.applicationMode, operatorConfirmed);
    if (refused) return refused;
  }
  const onboarding = trigger === 'manual' && !admin && entitlements.firstRunRequired;
  const effectiveTrigger = onboarding ? 'onboarding' : trigger;
  /** A search-only run never reaches an employer; a live run submits applications. */
  const consumes = mode === 'live';

  if (request.oneTime !== undefined) {
    if (trigger !== 'admin' || !consumes || !request.startedBy) {
      return { ok: false, status: 403, error: 'One-time run exceptions require an administrator starting a live run.' };
    }
    const actor = await query<{ email: string }>('SELECT email FROM users WHERE id = $1 AND blocked_at IS NULL', [request.startedBy]);
    if (!isAdmin(actor[0]?.email)) return { ok: false, status: 403, error: 'One-time run exceptions require an administrator.' };
    const oneTime = request.oneTime;
    if (oneTime?.applicationBudget !== undefined && !validOperatorApplicationBudget(oneTime.applicationBudget)) {
      return { ok: false, status: 400, error: 'Use a base application budget of at least $0.10 and a maximum between the base and $10.00.' };
    }
    if (!oneTime || typeof oneTime !== 'object' || Array.isArray(oneTime)
      || (oneTime.plan !== undefined && oneTime.plan !== VIP_RUN_PLAN.plan)
      || (oneTime.allowMissingSalary !== undefined && typeof oneTime.allowMissingSalary !== 'boolean')
      || (oneTime.includeSavedChoices !== undefined && typeof oneTime.includeSavedChoices !== 'boolean')
      || (oneTime.applicationModel !== undefined && oneTime.applicationModel !== 'minimax')
      || (oneTime.maxApplications !== undefined && (!Number.isInteger(oneTime.maxApplications) || oneTime.maxApplications < 1 || oneTime.maxApplications > USER_RUN_LIMITS.MAX_APPS_PER_DAY))
      || (oneTime.maxEvaluations !== undefined && (!Number.isInteger(oneTime.maxEvaluations) || oneTime.maxEvaluations < 1 || oneTime.maxEvaluations > (oneTime.plan ? VIP_RUN_PLAN.maxReviews : 200)))) {
      return { ok: false, status: 400, error: `Use 1–${USER_RUN_LIMITS.MAX_APPS_PER_DAY} applications and 1–${oneTime?.plan === VIP_RUN_PLAN.plan ? VIP_RUN_PLAN.maxReviews : 150} job reviews for a one-time run.` };
    }
    if (oneTime.plan && (request.approvals !== undefined || request.applicationMode === 'semi-auto')) return {ok:false,status:400,error:'A sponsored plan is for one Auto apply discovery run.'};
  }
  const sponsored = request.oneTime?.plan === VIP_RUN_PLAN.plan;
  if (sponsored) entitlements = sponsoredRunEntitlements(entitlements);
  let seeds: ReturnType<typeof discoverySeeds> = [];
  try { seeds = discoverySeeds(request.oneTime?.seedSeekJobs); }
  catch (error) { return {ok:false,status:400,error:(error as Error).message}; }
  if (seeds.length && (request.approvals !== undefined || request.jobIds !== undefined || request.externalUrl !== undefined)) return {ok:false,status:400,error:'Discovery leads cannot be combined with an approval or targeted retry.'};
  const sourceError = jobSourceSettingsError(request.clientOverrides ?? {}, admin, entitlements.employerSources, adzunaConfigured({ ...readEnv(), ...process.env }));
  if (sourceError) return { ok: false, ...sourceError };

  /**
   * Whether this account drives runs at all, checked before anything else.
   *
   * The UI hides these controls for a standard account, but hiding a button
   * is not a rule — this is. It covers every mode: a search-only run spends
   * the same fit checks as a live one, and left outside this check any
   * account could start as many as it liked.
   */
  if (trigger === 'manual') {
    const refused = manualRunRefusal(entitlements);
    if (refused) return refused;
  }
  if (onboarding && mode !== 'live') {
    return { ok: false, status: 403, error: 'Your first run must be a live run started from the Apply page.' };
  }

  const salaryRefused = expectedSalaryRefusal(await loadProfile(userId));
  if (salaryRefused && request.oneTime?.allowMissingSalary !== true) return salaryRefused;

  /**
   * Nothing works without one. The agent attaches a resume on nearly every
   * form, the fit check reads it, and the cover letter is written from it —
   * so a run without one wastes an employer's time and the candidate's
   * allowance before failing on the document step.
   */
  if (consumes && !(await listResumes(userId)).length) {
    return {
      ok: false,
      status: 400,
      error: 'Upload your resume first. Applications are built from it.',
    };
  }

  const settingsSnapshot = await runSettingsSnapshotForUser(userId, { unlimited: admin });
  const settings = settingsSnapshot.settings;
  const employersEnabled=!bonus?.hosted_only&&employerApplicationsEnabled(settings);

  /**
   * Only known per-account settings are accepted from a browser: without this
   * filter a request could set PROFILE_PATH or DATA_DIR and point its own run
   * at another account's files. An account that may not fine-tune cannot post
   * the behaviour settings either, whatever its UI is showing.
   */
  for (const [key, value] of Object.entries(request.clientOverrides ?? {})) {
    if(key==='EMPLOYER_APPLICATIONS_ENABLED')continue; // Changed only through the saved account preference.
    if (trigger !== 'manual' && trigger !== 'admin') break;
    if (!USER_SETTABLE_SETTINGS_KEYS.includes(key as (typeof USER_SETTABLE_SETTINGS_KEYS)[number])) continue;
    if (!mayEditRunSetting(key, entitlements)) continue;
    if (value !== undefined && value !== null && String(value).length) settings[key] = String(value);
  }

  /**
   * The plan decides last.
   *
   * Posted settings used to be merged after the plan was applied, and the
   * review screen posts every saved run setting — including the default of 40
   * jobs to evaluate — so Get Owtomated sold as 80 jobs a run reviewed 40,
   * and the Indeed board its pass includes was dropped whenever the account
   * had not picked boards itself.
   */
  const overrides = applyRunPolicy(settings, entitlements, admin && effectiveTrigger === 'manual' ? 'manual' : 'auto', settingsSnapshot.saved[PLATFORMS_CHOSEN_KEY] === '1', settingsSnapshot.saved[EMPLOYER_SOURCES_CHOSEN_KEY] === '1');
  if(bonus){
    overrides.BONUS_RUN_ID=bonus.id;
    overrides.MAX_APPS_PER_RUN=String(bonus.max_applications);
    overrides.MIN_SALARY=bonusSalaryFloor(settings.MIN_SALARY,Number(bonus.salary_discount_percent));
    if(bonus.hosted_only){
      overrides.PLATFORMS=entitlements.indeedApplications?'seek,indeed':'seek';
      overrides.APPLY_ONLY='hosted';
    }
    if(bonus.discovery_plan){
      overrides.KEYWORDS=bonus.discovery_plan.titles.join(', ');
      overrides.MAX_EVALUATIONS=String(bonus.discovery_plan.maxReviews);
    }
    if(bonus.jora_enabled){
      overrides.JORA_BETA_ENABLED='true';
      overrides.PLATFORMS=[...new Set([...overrides.PLATFORMS.split(','),'jora'])].join(',');
    }
  }
  if (sponsored) overrides.OPERATOR_PLAN = VIP_RUN_PLAN.plan;
  overrides.DISCOVERY_SEED_JOBS_JSON = JSON.stringify(bonus?.discovery_plan?.seedSeekJobs ?? seeds);
  overrides.APPLICATION_REVIEW_MODE = request.applicationMode === 'semi-auto' ? 'prepare' : '';
  // A preference-scoped operator batch need not replay earlier Skipped-view
  // choices. Keep those durable choices and explicit prepared approvals intact.
  overrides.INCLUDE_SAVED_CHOICES = request.oneTime?.includeSavedChoices === false ? 'false' : 'true';
  if (request.oneTime?.applicationModel) overrides.ADMIN_APPLICATION_MODEL = request.oneTime.applicationModel;
  if (request.oneTime?.applicationBudget) {
    overrides.OPERATOR_APPLICATION_BASE_USD = String(request.oneTime.applicationBudget.baseUsd);
    overrides.OPERATOR_APPLICATION_MAXIMUM_USD = String(request.oneTime.applicationBudget.maximumUsd);
  }
  overrides.PENDING_APPLICATION_KEYS_JSON = JSON.stringify(await pendingReviewKeys(userId, {
    refreshUncheckedEmployerDrafts: overrides.APPLICATION_REVIEW_MODE === 'prepare' && request.approvals === undefined,
  }));
  let selections;
  try { selections = request.approvals === undefined ? null : reviewSelection(request.approvals); }
  catch (error) { return { ok: false, status: 400, error: (error as Error).message }; }
  if(priorRunRepair&&selections){
    const cap=Number(overrides.MAX_APPS_PER_RUN);
    if(Number.isInteger(cap)&&cap>0)selections=selections.slice(0,cap);
    priorRunRepair.count=selections.length;overrides.PRIOR_RUN_REPAIR_COUNT=String(selections.length);
  }
  let prepaid: PreparedApplication[] = [];
  try {
    if (selections) prepaid = await applicationsForConfirmation(userId, selections);
  } catch (error) { return { ok: false, status: 409, error: (error as Error).message }; }
  const prepaidExternal = prepaid.filter(item => item.job.applicationMode === 'external' || isExternalApplicationUrl(item.formUrl)).length;
  let handoffSources = overrides.PLATFORMS;
  if(prepaidExternal>0&&!employersEnabled)return {ok:false,status:409,error:'Employer-site applications are off. Turn them on before confirming these applications.'};
  // Preparing an employer application already spent its credit. Allow the
  // exact prepared source even when no unused employer-site allowance remains.
  if (prepaidExternal > 0 && (entitlements.employerTrial || !entitlements.employerSources)) {
    entitlements={...entitlements,employerSources:true};
    overrides.PLATFORMS=[...new Set(prepaid.map(item=>item.job.platform??'seek'))].join(',');
  }
  const emailOnly = prepaid.length > 0 && prepaid.every(item => item.email);
  const gmail = await gmailAccess(userId);
  const needsBrowser = !emailOnly || gmail.provider === 'browser';
  if (prepaid.some(item => item.email) && !gmail.connected) return { ok: false, status: 409, error: 'Connect Gmail in Settings before confirming email applications.' };
  if (request.oneTime?.maxApplications !== undefined) overrides.MAX_APPS_PER_RUN = String(request.oneTime.maxApplications);
  if (request.oneTime?.maxEvaluations !== undefined) overrides.MAX_EVALUATIONS = String(request.oneTime.maxEvaluations);
  /**
   * An admin narrowing a run to boards is a decision, even when it reads like
   * the default: the policy turns a plain "seek" into "seek,indeed" for a pass
   * that includes Indeed, so "SEEK only" searched and applied on Indeed too.
   */
  const narrowedBoards = trigger === 'admin' ? String(request.clientOverrides?.PLATFORMS ?? '').trim() : '';
  if (narrowedBoards && narrowedBoards.split(',').every((board) => ['seek', 'indeed', 'adzuna', 'jora', ...(entitlements.employerSources ? EMPLOYER_SOURCES.map(source => source.id) : [])].includes(board.trim()))) {
    overrides.PLATFORMS = narrowedBoards;
    handoffSources = narrowedBoards;
  }
  try {
    applyJobSourceAccess(overrides, admin, entitlements.employerSources, adzunaConfigured({ ...readEnv(), ...process.env }));
  }
  catch (error) { return { ok: false, status: 400, error: (error as Error).message }; }
  let directExternalUrl: string | null = null;
  const listingUrl = bonus?.discovery_plan?.listingUrl ?? request.externalUrl;
  if (listingUrl !== undefined) {
    if (trigger !== 'admin') return { ok: false, status: 403, error: 'Only administrators can start a direct website application.' };
    if (mode !== 'live') return { ok: false, status: 400, error: 'A direct website application must be a live run.' };
    if (request.jobIds !== undefined || selections) return { ok: false, status: 400, error: 'Choose one job URL or a set of saved jobs.' };
    const checked = await validateExternalJobUrl(listingUrl);
    if (typeof checked !== 'string') return { ok: false, status: 400, error: checked.error };
    const board = jobBoardForUrl(checked);
    if (board) {
      const posting = nativeBoardPosting(checked);
      if (!posting) return {ok:false,status:400,error:'Paste the link to a specific job on this board.'};
      if (!overrides.PLATFORMS.split(',').includes(board) || (board === 'indeed' && !entitlements.indeedApplications)) {
        return {ok:false,status:403,error:`${BOARD_NAMES[board]} is outside this account’s selected sources or plan.`};
      }
      overrides.TARGET_BOARD_JOB_URL = posting.url;
      overrides.PLATFORMS = board;
    } else {
      if (!employersEnabled) return {ok:false,status:409,error:'Employer-site applications are off. Turn them on before starting a direct application.'};
      if (request.scope === 'hosted' || overrides.APPLY_ONLY === 'hosted' && request.scope !== 'external') return {ok:false,status:409,error:'An employer job link requires a run that allows employer-site applications.'};
      directExternalUrl = checked;
      overrides.DIRECT_EXTERNAL_JOB_URL = checked;
    }
    overrides.MAX_APPS_PER_RUN = '1';
    overrides.MAX_EVALUATIONS = '1';
  }
  if (request.jobIds !== undefined) {
    if (trigger !== 'admin') return { ok: false, status: 403, error: 'Only administrators can target a retry.' };
    if (!Array.isArray(request.jobIds) || !request.jobIds.length || request.jobIds.length > USER_RUN_LIMITS.MAX_APPS_PER_DAY || request.jobIds.some(id => typeof id !== 'string' || !/^(?:\d{6,12}|[a-f0-9]{16})$/i.test(id))) {
      return { ok: false, status: 400, error: `Provide between 1 and ${USER_RUN_LIMITS.MAX_APPS_PER_DAY} valid SEEK or Indeed job IDs.` };
    }
    const ids = [...new Set(request.jobIds)] as string[];
    const indeed=ids.every(id=>/^[a-f0-9]{16}$/i.test(id));
    if(!indeed&&ids.some(id=>!/^\d{6,12}$/.test(id)))return {ok:false,status:400,error:'Choose targeted jobs from one board per retry.'};
    const jobs = indeed?await targetedIndeedRetryJobs(userId,ids):await targetedSeekRetryJobs(userId, ids);
    if (!jobs) return { ok: false, status: 400, error: 'Targeted retries require an existing job record or a verified no-send attempt for this account.' };
    overrides.TARGET_SEEK_JOBS = indeed?'[]':JSON.stringify(jobs);
    overrides.TARGET_INDEED_JOBS = indeed?JSON.stringify(jobs):'[]';
    overrides.PLATFORMS = indeed?'indeed':'seek';
  }
  let standaloneRepair = false;
  if (request.repairJob) {
    const job = request.repairJob;
    standaloneRepair = standaloneEmployerForm(job, job.applicationUrl ?? job.url);
    if (!job.id || !job.title || !job.company || !job.url || !job.platform || request.jobIds || request.externalUrl || request.approvals
      || (!standaloneRepair && !String(overrides.PLATFORMS).split(',').includes(job.platform))) return {ok:false,status:409,error:'Repair job source is unavailable under current run settings.'};
    overrides.TARGET_REPAIR_JOB_JSON = JSON.stringify({ ...job, source: 'search', fitReview: undefined });
    overrides.PLATFORMS = job.platform;
  }

  if (request.scope === 'external' || request.scope === 'hosted') {
    // The authenticated admin route may narrow a customer's run as well.
    // Customer entitlements still control employer-site eligibility below.
    if (entitlements.runScopes || trigger === 'admin') overrides.APPLY_ONLY = request.scope;
  }
  if ((prepaidExternal > 0 || standaloneRepair) && overrides.APPLY_ONLY === 'hosted') {
    return { ok: false, status: 409, error: 'This application uses an employer website. Choose a run that allows employer-site applications.' };
  }

  if (consumes) {
    try {
      const accountAllowance = await billingStatus(userId, email);
      const allowance = bonus ? bonusRunAllowance(accountAllowance,bonus.max_applications) : sponsored ? sponsoredRunAllowance(accountAllowance) : accountAllowance;
      const unlimitedApplications = allowance.paid.unlimitedApplications === true;
      if (unlimitedApplications && !admin) {
        overrides.APPLICATIONS_UNLIMITED = 'true';
        // Unlimited ordinary runs still honor an administrator's explicit
        // one-time diagnostic cap and a direct single-vacancy preparation.
        if (request.oneTime?.maxApplications === undefined && request.externalUrl === undefined && !sponsored && !bonus) overrides.MAX_APPS_PER_RUN = 'none';
        // Every account has a daily ceiling, including unlimited passes.
        const chosenDailyCap = String(request.clientOverrides?.MAX_APPS_PER_DAY
          ?? (settingsSnapshot.saved[DAILY_APPLICATION_CAP_CHOSEN] === '1' ? settingsSnapshot.saved.MAX_APPS_PER_DAY : '') ?? '').trim();
        overrides.MAX_APPS_PER_DAY = String(dailyApplicationLimit(chosenDailyCap));
      }
      const externalUsedToday = admin ? 0 : await externalSubmittedToday(userId);
      // A pass with no separate employer quota can follow an approved
      // listing's real application route even when its saved route is unknown.
      const externalRemaining = selections && !unlimitedApplications ? prepaidExternal : employerApplicationAllowance(allowance);
      const employerLimit = sponsored
        ? Math.min(externalRemaining, Math.max(0, SPONSORED_EMPLOYER_SITES_PER_DAY - externalUsedToday))
        : externalRemaining;
      // Decided from the active pass here, never from a supplied override.
      const employerSitesAllowed = employersEnabled && (admin || employerLimit > 0);
      overrides.ALLOW_EXTERNAL_APPLY = employerSitesAllowed ? 'true' : 'false';
      if ((directExternalUrl || standaloneRepair) && overrides.ALLOW_EXTERNAL_APPLY !== 'true') {
        return { ok: false, status: 403, error: 'No employer-site application allowance is available for this account.' };
      }
      // The worker uses a daily counter with its current baseline plus this
      // run's remaining pass allowance. Get Owtomated needs no separate cap.
      if (admin) overrides.ADMIN_UNLIMITED = 'true';
      else {
        overrides.MAX_EXTERNAL_PER_DAY = unlimitedApplications && !sponsored ? '' : String(externalUsedToday + employerLimit);
        overrides.EXTERNAL_ATTEMPTS_TODAY = String(externalUsedToday);
      }

      if (admin) {
        // No allowance check and no clamp: the operator runs at the size they configured.
      } else {
        const refused = selections ? null : allowanceRefusal(allowance);
        if (refused) return refused;
        // Paid credits already receive a dedicated pooled address. Accounts
        // with only their free allowance borrow one until a submission lands.
        borrowFreeProxy = accountAllowance.paid.remaining < 1 && (sponsored || Boolean(bonus) || allowance.free.remaining > 0 || Boolean(selections));
        if (!selections && !unlimitedApplications) overrides.MAX_APPS_PER_RUN = String(Math.min(Number(overrides.MAX_APPS_PER_RUN || 1), allowance.totalRemaining));
        const renewal = accountAllowance.personalRenewal;
        if (renewal?.status === 'extended' && request.applicationMode !== 'semi-auto' && !sponsored && !bonus) {
          const untilTarget = renewal.offer.minimumSubmissions - renewal.confirmedCount;
          const current = overrides.MAX_APPS_PER_RUN === 'none' ? Infinity : Number(overrides.MAX_APPS_PER_RUN || 1);
          overrides.MAX_APPS_PER_RUN = String(Math.min(current, Math.max(1, untilTarget)));
        }
      }
    } catch (error) {
      return { ok: false, status: 503, error: `Could not verify run allowance: ${(error as Error).message}` };
    }
  } else {
    /**
     * A search submits nothing and spends no allowance, but it should review
     * the same jobs a live run would: employer-site listings included for an
     * account that may apply to them. Left unset, a search treated every
     * employer-site listing as "external application disabled", so an
     * employer-sites-only search could never find a job (0 of 191 on 4 Oct).
     */
    const allowance = await billingStatus(userId, email).catch(() => null);
    overrides.ALLOW_EXTERNAL_APPLY = employersEnabled && (admin || allowance && employerApplicationAllowance(allowance) > 0) ? 'true' : 'false';
  }

  /**
   * A run that could not submit anything is refused, not started.
   *
   * The bot checks the daily limit as it starts and stops at once, so a run
   * begun with the limit already reached finished in under a second with
   * nothing to show — it looked stalled, and it spent a run from the day's
   * allowance and a scheduled slot. Counted in the candidate's own day, the
   * same count the dashboard shows as "sent today".
   */
  if (consumes) {
    const limit = Math.min(dailyApplicationLimit(overrides.MAX_APPS_PER_DAY),entitlements.maxApplicationsPerDay??USER_RUN_LIMITS.MAX_APPS_PER_DAY);
    overrides.MAX_APPS_PER_DAY=String(limit);
    const sent = await submittedToday(userId).catch(() => 0);
    if (Number.isFinite(limit) && sent >= limit) {
      return {
        ok: false,
        status: 429,
        error: `Today's limit of ${limit} applications is reached (${sent} sent). Runs resume tomorrow${entitlements.fineTune ? ', or raise the daily application cap in the run settings' : ''}.`,
      };
    }
  }

  /**
   * The run needs the account's browser profile to itself.
   *
   * A person still signing in keeps it for now if the scheduler is asking;
   * if they pressed Start themselves, they are done signing in. Sign-in
   * checks already going are waited for; only then is anything else holding
   * the profile a browser nobody is using any more.
   */
  if (needsBrowser && sessionFor(userId)) {
    // Only the account holder pressing Start ends their own sign-in; nobody else closes a window they are using.
    if (trigger !== 'manual') return { ok: false, status: 409, error: 'A sign-in is in progress for this account.' };
    await stopSignin(userId);
  }

  if (needsBrowser) {
    const browserReady = await waitForSigninChecks(userId);
    if (!browserReady.ok) return { ok: false, status: 409, error: browserReady.error };
  }

  /**
   * Only boards this account is signed in to.
   *
   * A board not confirmed signed in cannot be searched or applied on, so it
   * is left out of the run and the run says so. With no signed-in board left there is
   * nothing to run, and the reason is given instead of an empty run.
   */
  const suppliedBoards = (overrides.PLATFORMS || 'seek').split(',').map(board => board.trim()).filter(Boolean);
  const allowStandalone = (draft: PreparedApplication) => overrides.ALLOW_EXTERNAL_APPLY === 'true'
    && overrides.APPLY_ONLY !== 'hosted' && standaloneEmployerForm(draft.job, draft.formUrl);
  const approvalPlatforms = new Set<string>(prepaid.map(item => item.job.platform ?? 'seek'));
  const needsSourceAccess = !directExternalUrl && !emailOnly && !standaloneRepair;
  const boards = needsSourceAccess ? suppliedBoards.filter(board => !selections || approvalPlatforms.has(board)) : [];
  /**
   * A board last seen signed out gets one fresh check before it is written
   * off. The check signs a lapsed session back in with the account the
   * browser already holds, so a session that expired overnight costs a minute
   * here instead of every run until a person notices.
   */
  for (const board of boards) {
    if (board !== 'seek' && board !== 'indeed') continue;
    const state = readSiteState(userId, board);
    // An unknown state may still have valid cookies (for example after a
    // migration or restored browser profile), so verify it instead of
    // silently dropping the board. A board the person explicitly signed out
    // of stays out until they sign in again.
    if (!state || (state.signedIn === false && !state.signedOutByPerson)) await checkSignin(userId, board);
  }
  const { supported: supportedBoards, unavailable, usable } = availableJobSources(boards, entitlements.employerSources, board => readSiteState(userId, board)?.signedIn === true, adzunaConfigured({ ...readEnv(), ...process.env }));
  const selectedSources = handoffSources.split(',').map(board => board.trim());
  overrides.ALLOWED_NATIVE_HANDOFF_BOARDS = (['seek', 'indeed'] as const)
    .filter(board => selectedSources.includes(board) && (board !== 'indeed' || entitlements.indeedApplications)
      && readSiteState(userId, board)?.signedIn === true).join(',');
  if (!directExternalUrl && usable.length && usable.every(isEmployerSource) && overrides.APPLY_ONLY === 'hosted') {
    return { ok: false, status: 400, error: 'Employer feeds use employer-site applications. Choose a normal or employer-sites run.' };
  }
  if (consumes && needsSourceAccess && !usable.length && (!selections || boards.length > 0)) {
    return {
      ok: false,
      status: 428,
      error: `${listNames(unavailable.length ? unavailable : supportedBoards)} ${unavailable.length === 1 ? 'is' : 'are'} not confirmed signed in. Sign in on the Apply page, then start the run again.`,
    };
  }
  if (needsSourceAccess) overrides.PLATFORMS = usable.join(',');
  if (seeds.length && !usable.includes('seek')) return {ok:false,status:428,error:'Sign in to SEEK before running these discovery leads.'};
  if (unavailable.length) overrides.SKIPPED_BOARDS = unavailable.join(',');

  /**
   * The run's record is made first, so the runner can write how it ended onto
   * it, and removed again if the start is refused.
   *
   * A refused start — the pool was full, or this account was already running
   * — never reached an employer, so it must not spend a slot; the scheduler
   * simply tries again on its next tick. The allowance counts a normal
   * completion or confirmed submissions, independently of process health;
   * an unsuccessful empty attempt remains eligible for a retry.
   */
  let started = false;
  let approved: PreparedApplication[] = [];
  try {
    if (selections) {
      if (selections.length > Number(overrides.MAX_APPS_PER_RUN === 'none' ? Infinity : overrides.MAX_APPS_PER_RUN)) {
        return { ok: false, status: 400, error: `Confirm at most ${overrides.MAX_APPS_PER_RUN} applications in one run.` };
      }
      try { approved = await claimApplicationReviews(userId, selections); }
      catch (error) {
        if (error instanceof ApplicationReviewError) return { ok: false, status: 409, error: error.message };
        throw error;
      }
      const permitted = new Set(emailOnly ? suppliedBoards : usable);
      if (approved.some(item => !permitted.has(item.job.platform ?? 'seek') && !allowStandalone(item))) return { ok: false, status: 403, error: 'One of these applications uses a job board outside your current settings or plan.' };
      overrides.PLATFORMS = [...new Set(approved.map(item => item.job.platform ?? 'seek'))].join(',');
      overrides.APPLICATION_REVIEW_MODE = 'approved';
      overrides.APPROVED_APPLICATIONS_JSON = JSON.stringify(approved);
      overrides.MAX_APPS_PER_RUN = String(approved.length);
      overrides.MAX_EVALUATIONS = String(approved.length);
    }
    // Decided as late as possible, so the run starts on the route that is up now rather than a minute ago.
    if (needsBrowser) {
      const route = await browserRoute(userId, borrowFreeProxy);
      if (route.proxyServer) {
        overrides.BROWSER_PROXY_SERVER = route.proxyServer;
        overrides.BROWSER_ROUTE_NOTE = describeRoute(route.status);
      }
    }

    const launch = async (): Promise<StartRunOutcome> => {
      const runStartId = await recordRunStart(userId, mode, effectiveTrigger, request.startedBy, request.initiatorDevice, Boolean(selections));
      if (!runStartId) throw new Error('Could not save the run start.');
      if(bonus){
        await query("UPDATE run_starts SET operator_options=COALESCE(operator_options,'{}'::jsonb)||$3::jsonb WHERE id=$1 AND user_id=$2",
          [runStartId,userId,JSON.stringify({bonusRunId:bonus.id,bonus:true,complimentary:true,maxApplications:bonus.max_applications,
            minimumSalary:overrides.MIN_SALARY,originalMinimumSalary:settings.MIN_SALARY,salaryDiscountPercent:Number(bonus.salary_discount_percent),joraEnabled:bonus.jora_enabled,hostedOnly:bonus.hosted_only,
            ...(bonus.discovery_plan?{bonusDiscovery:bonus.discovery_plan,keywords:overrides.KEYWORDS,
              maxEvaluations:bonus.discovery_plan.maxReviews,timeoutMinutes:bonus.discovery_plan.timeoutMinutes}:{})})]);
        await bindBonusRun(bonus.id,userId,runStartId);
      }
      if (sponsored) await query('UPDATE run_starts SET operator_options=$3::jsonb WHERE id=$1 AND user_id=$2',
        [runStartId,userId,JSON.stringify({plan:VIP_RUN_PLAN.plan,complimentary:true,maxEvaluations:Number(overrides.MAX_EVALUATIONS),maxApplications:Number(overrides.MAX_APPS_PER_RUN),timeoutMinutes:VIP_RUN_PLAN.timeoutMinutes,
          keywords:overrides.KEYWORDS,seedSeekJobIds:seeds.map(job=>job.id)})]);
      if (request.repairCaseId) await query('UPDATE run_starts SET repair_case_id=$2 WHERE id=$1 AND user_id=1',[runStartId,request.repairCaseId]);
      if (request.oneTime?.applicationBudget) await query("UPDATE run_starts SET operator_options=COALESCE(operator_options,'{}'::jsonb)||$3::jsonb WHERE id=$1 AND user_id=$2",
        [runStartId,userId,JSON.stringify({applicationBudget:request.oneTime.applicationBudget})]);
      if(priorRunRepair)await query("UPDATE run_starts SET operator_options=COALESCE(operator_options,'{}'::jsonb)||$3::jsonb WHERE id=$1 AND user_id=$2",[runStartId,userId,JSON.stringify({priorRunRepair})]);
      const result = await runner.start(
        mode,
        overrides,
        userId,
        undefined,
        undefined,
        runStartId,
        request.repairCaseId,
        { chargeSubmission: mode === 'live' && !admin && !selections && !sponsored && !bonus, releaseProxy: borrowFreeProxy },
      );
      if (!result.ok) {
        if(bonus)await query("UPDATE bonus_runs SET status='queued',run_start_id=NULL WHERE id=$1 AND user_id=$2 AND run_start_id=$3",[bonus.id,userId,runStartId]);
        await discardRunStart(runStartId).catch(() => {});
        return { ok: false, status: /already|in progress|being prepared|installing an update/i.test(result.error ?? '') ? 409 : 503, error: result.error ?? 'Could not start the run.' };
      }

      started = true;
      return { ok: true, mode, ...(priorRunRepair?{priorRunRepair}:{}) };
    };
    if (trigger === 'auto') {
      return await scheduledStart(userId, request.scheduleGeneration!, request.applicationMode!, entitlements.autoRunsPerDay, launch)
        ?? { ok: false, status: 409, error: 'The schedule was paused or this slot is no longer due.' };
    }
    return await launch();
  } finally {
    if (!started && approved.length) await releaseApplicationReviews(userId, approved.map(item => item.id), selections ?? []);
    // Route selection happens before the runner reserves a slot. Any failure
    // between those two points must return the loan as well.
    if (borrowFreeProxy && !started) await releaseFreeProxy(userId).catch(() => {});
  }
}
