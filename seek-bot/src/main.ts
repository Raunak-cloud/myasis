import { submitApprovedEmail } from './gmail-mailbox.js';
import { runApprovedEmailBatch } from './approved-email-run.js';
import { normaliseAttentionOutcome } from './blocked-questions.js';
import type { BrowserContext, Page } from 'patchright';
import { setTimeout as pause } from 'node:timers/promises';
import { applyToJobWithAgent, type ApplyDeps } from './agent/apply-agent.js';
import { applyToEmployerJob } from './agent/apply-employer-job.js';
import { withApplicationAllowance } from './application-allowance.js';
import { applicationFailureContext } from './application-diagnostics.js';
import { assertReviewModelConfigured, applicationAgentIdentity, applicationModelIdentity, assertApplicationBrowserConfigured } from './application-model.js';
import { applicationWorkerPage } from './application-worker-page.js';
import { ApplicationSlots, AsyncMutex, nextApplicationCandidate, withApplicationWorker } from './application-workers.js';
import { applyToIndeedJob } from './apply-indeed.js';
import { judgePage, WALL_STATES } from './blocker.js';
import {
applicationWorkerContexts,
closeBrowser,
ensureIndeedSignedIn,
ensureSignedIn,
getPage,
jitter,
launchBrowser,
showLiveActivity,
workingIn,
} from './browser.js';
import { config, loadProfile } from './config.js';
import { readNativeBoardTarget, readSavedEmployerListing, runDirectExternalApplication } from './direct-external.js';
import { nativeBoardPosting } from './job-board-url.js';
import {
fetchJobDetail as fetchJobDetailIndeed,
search as searchIndeed,
} from './discovery-indeed.js';
import {
discoveryBatchEnd,
discoveryPriorityFloor,
discoveryReviewOrder,
} from './discovery-policy.js';
import { fetchJobDetail, search } from './discovery.js';
import { discoverySearches, type DiscoverySearch } from './discovery-search.js';
import { discoverySeeds } from './discovery-seeds.js';
import { passesListingAge } from './listing-age.js';
import { EmployerFeedDiscovery } from './employer-feeds.js';
import type { EmployerFeedBatch } from './employer-feed-paging.js';
import {workdaySearchCache} from './workday-search-cache.js';
import {publicEmployerSearchCache} from './public-employer-search-cache.js';
import {resolve} from 'node:path';
import {readFileSync} from 'node:fs';
import { EMPLOYER_SOURCES, employerFeedsEnabled } from './employer-source-config.js';
import { allowedNativeHandoffBoards, assertExternalJobUrl, guardExternalNavigations } from './external-url.js';
import { configureLiveWorkers, resetLiveWorkers } from './live-workers.js';
import { assessFit, rankJobsForReview, reviewKey, type FitAssessment } from './llm.js';
import { SitePacer } from './pacing.js';
import { measured, metric } from './pipeline.js';
import { enabledPlatforms, isApplicationOnlyPlatform, type PlatformId } from './platforms.js';
import { REVIEW_TTL, ReviewCache, applicationRejectionCache, listingFingerprint, reviewCacheMetadata, reviewContentFingerprint, reviewContextFingerprint, currentFitReview } from './review-cache.js';
import { completedReview } from './completed-reviews.js';
import { strictApplicationRules, strictListingRejection, strictTitleRejection } from './strict-application-rules.js';
import { ApplicationSkipMemory } from './application-skip-memory.js';
import { chosenListings, loadReviewVerdicts } from './review-verdicts.js';
import { countHealth, setRunSearchProgress } from './run-health.js';
import { groupRunFilters } from './run-progress.js';
import { outsideScope, runScope, SCOPE_LABEL, scopeSkipReason } from './run-scope.js';
import { deterministicExclusion, scoreJob } from './scoring.js';
import { AppliedIndex, logOutcome, saveRunSummary, syncFromSeek, recordUnconfirmedApplication } from './store.js';
import { reviewDuplicate, DuplicateReviewQueue, duplicateSubmissionKeys } from './duplicate-review.js';
import type { ApplyOutcome, CandidateProfile, JobListing } from './types.js';
import { approvedApplications, approvedApplication, pendingApplicationKeys, preparingApplications, withApprovedRetry } from './application-review.js';
import { deferredTechnicalRetryKeys, claimTechnicalRetryFallback } from './technical-retry-client.js';
import { retryShortfall, PREPAID_RETRY_SUBMITTED, type TechnicalRetryCandidate, type TechnicalAttempt } from './technical-retry-types.js';
import { applicationKeys } from './application-identity.js';
import { waitingForCurrentAnswers } from './answer-eligibility.js';
import { runDeadline } from './run-deadline.js';
import { prepareMatchedJob } from './prepare-job.js';
import { AdzunaDiscovery } from './adzuna.js';
import { adzunaConfigured } from './adzuna-config.js';
import { fetchAdzunaDetail, applyToAdzunaJob } from './adzuna-browser.js';
import { searchJora, fetchJoraDetail, applyToJoraJob } from './jora-browser.js';

const searchOnly = process.argv.includes('--search-only');
const doSync = process.argv.includes('--sync');
function discoveredWorkdaySites(): string[] {
  try {const sites=JSON.parse(readFileSync(process.env.WORKDAY_DIRECTORY_FILE??'','utf8'));return Array.isArray(sites)?sites:[];}
  catch{return [];}
}
function discoveredPublicSites():string[] {
  try {const sites=JSON.parse(readFileSync(process.env.PUBLIC_EMPLOYER_DIRECTORY_FILE??'','utf8'));return Array.isArray(sites?.greenhouse)?sites?.greenhouse:[];}
  catch{return [];}
}

/**
 * One entry per platform with a real adapter. `main.ts` no longer talks to
 * SEEK directly — it loops over `enabledPlatforms(config.platforms)` and
 * dispatches through this table, so SEEK-only, Indeed-only, or both in one
 * pass all go through the same discover → filter → score → apply pipeline.
 * Search batches continue until the age boundary or actual result exhaustion.
 */
interface PlatformAdapter {
  id: PlatformId;
  label: string;
  /** Public API discovery needs no sign-in or browser reading pause. */
  apiDiscovery?: boolean;
  sessionOptional?: boolean;
  scopedSearch?: boolean;
  newestFirst?: boolean;
  assertSignedIn: (page: Page) => Promise<void>;
  search: (page: Page, keywords: string, pageNum: number, scope?: DiscoverySearch) => Promise<JobListing[] | EmployerFeedBatch>;
  fetchJobDetail: (page: Page, job: JobListing) => Promise<JobListing>;
  apply: (page: Page, job: JobListing, profile: CandidateProfile, deps: ApplyDeps) => Promise<ApplyOutcome>;
}

const ADAPTERS = new Map<PlatformId, PlatformAdapter>([
  ['jora', { id: 'jora', label: 'Jora', scopedSearch: true, newestFirst: true, sessionOptional: true,
    assertSignedIn: async () => {}, search: searchJora, fetchJobDetail: fetchJoraDetail, apply: applyToJoraJob }],
  [
    'seek',
    {
      id: 'seek',
      label: 'SEEK',
      newestFirst: true,
      assertSignedIn: ensureSignedIn,
      search,
      fetchJobDetail,
      apply: applyToJobWithAgent,
    },
  ],
  [
    'indeed',
    {
      id: 'indeed',
      label: 'Indeed',
      newestFirst: true,
      assertSignedIn: ensureIndeedSignedIn,
      search: searchIndeed,
      fetchJobDetail: fetchJobDetailIndeed,
      apply: applyToIndeedJob,
    },
  ],
]);

if (adzunaConfigured()) {
  const discovery = new AdzunaDiscovery({ appId: process.env.ADZUNA_APP_ID!, appKey: process.env.ADZUNA_APP_KEY!, maxAgeDays: config.rules.maxAgeDays });
  ADAPTERS.set('adzuna', {
    id: 'adzuna', label: 'Adzuna', apiDiscovery: true, scopedSearch: true, newestFirst: true,
    assertSignedIn: async () => {}, search: (_page, keyword, page, scope) => discovery.search(keyword, page, scope),
    fetchJobDetail: fetchAdzunaDetail, apply: applyToAdzunaJob,
  });
}


if (employerFeedsEnabled(process.env)) {
  for (const source of EMPLOYER_SOURCES) {
    if (!config.platforms.includes(source.id)) continue;
    const discovery = new EmployerFeedDiscovery(source.id, process.env[source.key] || undefined, {
      warn: message => console.warn(`  ! ${message}`), shouldStop:()=>runDeadline.reached,
      ...(source.id === 'workday' ? { healthDirectory: resolve(import.meta.dirname, '../data/public-employer-feed-health') } : {}),
      additionalTargets: source.id === 'workday' ? discoveredWorkdaySites() : discoveredPublicSites(),
      ...(source.id==='workday'?{fetch:workdaySearchCache(resolve(import.meta.dirname,'../data/public-workday-search-cache'))}
        :{fetch:publicEmployerSearchCache(resolve(import.meta.dirname,'../data/public-employer-search-cache'))}) });
    ADAPTERS.set(source.id, {
      id: source.id, label: source.label, apiDiscovery: true,
      assertSignedIn: async () => {},
      search: (_page, keyword, page) => discovery.searchBatch(keyword, page),
      fetchJobDetail: (_page, job) => discovery.detail(job),
      apply: async (page, job, profile, deps) => applyToEmployerJob(page, job, profile, deps, { refresh: job => discovery.detail(job) }),
    });
  }
}

/** Historical drafts and known vacancies retain their original source identity.
 * This adapter never discovers jobs or opens a native board without its login. */
function applicationAdapter(id: PlatformId): PlatformAdapter | undefined {
  const configured = ADAPTERS.get(id);
  if (configured || !isApplicationOnlyPlatform(id)) return configured;
  return {
    id, label: id === 'external' ? 'Employer site' : id, apiDiscovery: true,
    assertSignedIn: async () => {}, search: async () => [],
    fetchJobDetail: (page, job) => approvedApplication(job)
      ? Promise.resolve({ ...job, applicationMode: 'external' })
      : readSavedEmployerListing(page, job),
    apply: applyToEmployerJob,
  };
}

async function main() {
  const startedAt = performance.now();
  if (runDeadline.reached) return;
  const approvals = approvedApplications();
  if (!searchOnly && await runApprovedEmailBatch(approvals)) return;
  const profile = loadProfile();
  const directExternalUrl = process.env.DIRECT_EXTERNAL_JOB_URL
    ? await assertExternalJobUrl(process.env.DIRECT_EXTERNAL_JOB_URL)
    : null;
  let boardTarget = process.env.TARGET_BOARD_JOB_URL ? nativeBoardPosting(process.env.TARGET_BOARD_JOB_URL) : null;
  const repairTarget: JobListing | null = process.env.OWTOMATE_REPAIR_CASE_ID && process.env.TARGET_REPAIR_JOB_JSON
    ? JSON.parse(process.env.TARGET_REPAIR_JOB_JSON) : null;
  if (process.env.TARGET_BOARD_JOB_URL && (!boardTarget || !config.platforms.includes(boardTarget.platform))) throw new Error('Invalid or unavailable board posting for this run.');
  if (!approvals.length && !repairTarget && !boardTarget && !directExternalUrl && !config.keywords.length && !config.targetRole) throw new Error('Set your job search terms or target role before running.');
  console.log(`Profile: ${profile.name} · ${profile.suburb ?? ''} · relocate=${profile.willingToRelocate}`);

  assertReviewModelConfigured();
  if (!searchOnly) assertApplicationBrowserConfigured();
  if (config.coverLetter.mode === 'reuse' && !config.coverLetter.reusableText) {
    throw new Error('Cover-letter mode is set to reuse, but no reusable cover letter was provided.');
  }
  if (!searchOnly) {
    console.log(
      `Browser agent: ${applicationAgentIdentity().model} ` +
        `($${config.celeris.budgetUsdPerApplication.toFixed(3)}/application; spending and time limits apply)`,
    );
  }
  console.log(
    `Cover letters: ${config.coverLetter.mode === 'reuse' ? 'reuse the provided letter' : 'AI-tailored for every job'}`,
  );

  let index = new AppliedIndex();
  const technicalRetryKeys=deferredTechnicalRetryKeys();
  const reviewCache = new ReviewCache({
    // External listings are valid in a normal run, but known misses in a
    // hosted-only run. Normal runs still ignore this scoped suppression.
    allowExternalApply: config.allowExternalApply && runScope() !== 'hosted',
  });
  const reviewContext = reviewContextFingerprint(profile);
  const strictRules = strictApplicationRules(config.aiInstructions);
  const strictReviewContext = strictRules ? reviewContext : undefined;
  const applicationSkips = new ApplicationSkipMemory();
  const rememberExistingApplication = (job: JobListing, reason: string) => {
    if (index.hasApplication(job)) return;
    index.add({
      jobId: job.id,
      title: job.title,
      company: job.company,
      location: job.location,
      url: job.url,
      ...(job.applicationUrl ? { applicationUrl: job.applicationUrl } : {}),
      appliedAt: new Date().toISOString(),
      score: 0,
      platform: job.platform ?? 'seek',
      scoreReasons: [reason],
      submittedByMyasis: false,
    });
  };
  const already = index.appliedToday();
  console.log(`Known applications: ${index.all.length} (${already} today)`);

  if (already >= config.limits.maxApplicationsPerDay) {
    console.log(`Daily cap of ${config.limits.maxApplicationsPerDay} already reached. Stopping.`);
    return;
  }

  let platforms = approvals.length ? [...new Set(approvals.map(item => item.job.platform ?? 'seek'))]
    .filter(id => config.platforms.includes(id)).map(id => ({ id, label: applicationAdapter(id)?.label ?? id }))
    : repairTarget?.platform && isApplicationOnlyPlatform(repairTarget.platform) && config.platforms.includes(repairTarget.platform)
      ? [{ id: repairTarget.platform, label: applicationAdapter(repairTarget.platform)?.label ?? repairTarget.platform }]
    : directExternalUrl ? [] : enabledPlatforms(boardTarget?.platform ?? config.platforms.join(','));
  console.log(directExternalUrl ? 'Run target: one direct employer website URL' : `Platforms this run: ${platforms.map((p) => p.label).join(', ')}`);
  if (process.env.BROWSER_ROUTE_NOTE) console.log(`Applying from: ${process.env.BROWSER_ROUTE_NOTE}`);
  // Boards the dashboard left out because the account is signed out of them.
  for (const board of (process.env.SKIPPED_BOARDS ?? '').split(',').map((b) => b.trim()).filter(Boolean)) {
    console.log(`⚠ ${board === 'indeed' ? 'Indeed' : 'SEEK'}: not signed in, so it was left out of this run.`);
  }
  if (runScope() !== 'all') console.log(`Scope: ${SCOPE_LABEL[runScope()]}`);

  if (runDeadline.reached) return;
  const ctx = await launchBrowser();
  resetLiveWorkers(config.dataDir);
  const directNavigation = directExternalUrl ? await guardExternalNavigations(ctx) : null;
  let page = await getPage(ctx);
  await workingIn(page);

  try {
    if (directExternalUrl) {
      if (runDeadline.reached) return;
      const redirected = await runDirectExternalApplication(page, directExternalUrl, profile, () => directNavigation?.blocked() ?? null);
      if (!redirected) return;
      if (!allowedNativeHandoffBoards().includes(redirected.platform)) throw new Error('This redirected job board is outside the account’s available destinations.');
      await directNavigation?.stop();
      boardTarget = redirected;
      platforms = enabledPlatforms(redirected.platform);
    }
    // ---- per-platform sign-in and discovery ---------------------
    // A sign-in failure or a stale session on one platform must not take the
    // other down with it — seek.md requires exactly this isolation.
    const seen = new Map<string, JobListing>();
    const shortlist: JobListing[] = [];
    const skips = new Map<string, number>();
    const priorityFloor = discoveryPriorityFloor(applicationModelIdentity().selection);
    const reviewPriorities = new Map<string, { priority: number; reason: string }>();
    const active: PlatformAdapter[] = [];
    /** Every job that qualified this run, applied for yet or not. */
    let qualified = 0;
    const publishSearchProgress = () => setRunSearchProgress({
      found: seen.size, matched: qualified,
      reviewLimit: Number.isFinite(config.limits.maxEvaluations) ? config.limits.maxEvaluations : 'unlimited',
      sources: active.map(adapter => adapter.label), filters: groupRunFilters(skips),
    });
    publishSearchProgress();
    /** Each board's own polite gap between searches (seek-bot/src/pacing.ts). */
    const sitePacer = new SitePacer();
    const platformReads = new Map<PlatformId, AsyncMutex>();
    const readPlatform = <T>(platform: PlatformId, read: () => Promise<T>): Promise<T> => {
      let mutex = platformReads.get(platform);
      if (!mutex) platformReads.set(platform, mutex = new AsyncMutex());
      return mutex.run(read);
    };
    const targetedAdapters = new Set<PlatformId>();
    const bump = (reason: string) => skips.set(reason, (skips.get(reason) ?? 0) + 1);
    const explicitlyRequested = (job: JobListing): boolean => Boolean(approvedApplication(job) || job.source === 'chosen'
      || boardTarget && boardTarget.id === job.id && boardTarget.platform === job.platform
      || targeted.some(item => item.job_id === job.id && (job.platform ?? 'seek') === 'seek')
      || targetedIndeed.some(item => item.job_id === job.id && job.platform === 'indeed')
      || repairTarget && repairTarget.id === job.id && repairTarget.platform === (job.platform ?? 'seek'));
    const unchangedApplicationSkip = (job: JobListing): boolean => {
      if (explicitlyRequested(job)) return false;
      const prior = applicationSkips.prior(job, reviewContext);
      if (!prior) return false;
      bump('previously skipped (unchanged)');
      console.log(`  – unchanged application skip: ${job.title} @ ${job.company} — ${prior.reason}`);
      return true;
    };
    const waitingOnCandidate = (job: JobListing): boolean => {
      // These existing explicit flows may inspect/recapture an old question;
      // none grants an answer, changes approval or permits an extra send.
      if (explicitlyRequested(job)) return false;
      return waitingForCurrentAnswers(job,preparingApplications()?'preparation':'application');
    };
    const skipExistingApplication = (job: JobListing): boolean => {
      const review = reviewDuplicate(job, index.all);
      if (review.decision !== 'duplicate') return false;
      const reason = review.reason;
      if (job.alreadyApplied) rememberExistingApplication(job, reason);
      bump('already applied');
      console.log(`  – skipped (already applied): ${job.title} @ ${job.company}`);
      logOutcome({ status: 'already-applied', jobId: job.id, reason, title: job.title, company: job.company, url: job.url,
        reviewId: approvedApplication(job)?.id });
      return true;
    };
    /**
     * Boards whose security check could not be passed this run. One board's
     * wall used to end the whole run: an Indeed Cloudflare check that
     * CapMonster could not solve while searching was thrown all the way up as
     * "Fatal", so SEEK, signed in and working, never got its turn. A blocked
     * board is now dropped for the rest of the run and the others carry on.
     */
    const blockedPlatforms = new Set<PlatformId>();
    const isVerificationWall = (error: unknown) =>
      /VerificationBlocked/i.test((error as Error)?.name ?? '') || /security verification|captcha|cloudflare/i.test((error as Error)?.message ?? '');
    const blockPlatform = (adapter: PlatformAdapter, error: unknown) => {
      if (blockedPlatforms.has(adapter.id)) return;
      blockedPlatforms.add(adapter.id);
      console.log(`
⚠ ${adapter.label}: ${(error as Error).message} ${adapter.label} is left out for the rest of this run; the other board(s) carry on.`);
    };

    /** Keep enough backups for unavailable/already-applied listings. */
    const candidateCap = Math.max(12, config.limits.maxApplicationsPerRun * 3);
    let rankingAvailable = true;
    const priorRejections = new Set<string>();
    const listingKey = (job: JobListing) => `${job.platform ?? 'seek'}:${job.id}`;

    /** Cheap checks run as each result page arrives, before more pages load. */
    const ingest = (jobs: JobListing[], adapter: PlatformAdapter): JobListing[] => {
      const accepted: JobListing[] = [];
      for (const raw of jobs) {
        const job = { ...raw, platform: raw.platform ?? adapter.id };
        const key = `${adapter.id}:${job.id}`;
        if (seen.has(key)) continue;
        seen.set(key, job);
        job.discoveryFingerprint = listingFingerprint(job);

        if (skipExistingApplication(job)) continue;
        if (unchangedApplicationSkip(job)) continue;
        if (!approvedApplications().length && job.source!=='chosen' && applicationKeys(job).some(key=>technicalRetryKeys.has(key))) {
          bump('saved for application retry');continue;
        }
        if (!approvedApplications().length && applicationKeys(job).some(key => pendingApplicationKeys().has(key))) {
          bump('awaiting your confirmation');
          continue;
        }

        if (waitingOnCandidate(job)) {
          bump('waiting for your answers');
          continue;
        }

        const titleMismatch = strictRules && strictTitleRejection(strictRules, job.title);
        if (titleMismatch) {
          bump('fit mismatch');
          logOutcome({status:'skipped',jobId:job.id,title:job.title,company:job.company,url:job.url,reason:titleMismatch});
          continue;
        }
        const completed = completedReview(job, strictReviewContext);
        if ((completed ? !completed.assessment.shouldApply : !strictRules && reviewCache.reviewed(job)) && !approvedApplication(job) && job.source !== 'chosen') {
          bump('already reviewed');
          continue;
        }

        const prior = strictRules || approvedApplication(job) || job.source === 'chosen' ? undefined : reviewCache.suppression(job, reviewContext);
        if (prior) {
          bump(`recent ${prior.disposition}`);
          continue;
        }
        if (!strictRules && !approvedApplication(job) && job.source !== 'chosen' && reviewCache.prior(job, reviewContext)) priorRejections.add(key);
        if (job.applicationMode === 'external' && !config.allowExternalApply) {
          bump('external application disabled');
          logOutcome({
            status: 'off-platform', jobId: job.id, title: job.title, company: job.company,
            redirectedTo: job.applicationUrl ?? 'employer site',
            reviewCache: reviewCacheMetadata(job, 'external', reviewContext, REVIEW_TTL.external),
          });
          continue;
        }
        if (job.applicationMode && job.applicationMode !== 'unknown' && outsideScope(job.applicationMode)) {
          bump('outside run scope');
          continue;
        }
        const excluded = deterministicExclusion(job);
        if (excluded) {
          bump(excluded.startsWith('excluded company:') ? 'excluded company' : 'listing age');
          console.log(`  – ${job.title} @ ${job.company} — ${excluded}`);
          logOutcome({ status: 'skipped', jobId: job.id, reason: excluded, title: job.title, company: job.company });
          continue;
        }
        shortlist.push(job);
        accepted.push(job);
      }

      publishSearchProgress();
      return accepted;
    };

    /** Rank only the new batch; earlier batches stay in the combined queue. */
    const rankNew = async (jobs: JobListing[]): Promise<void> => {
      jobs = jobs.filter(job => passesListingAge(job, config.rules.maxAgeDays) && !priorRejections.has(listingKey(job)));
      if (runDeadline.reached || !jobs.length || !rankingAvailable || approvedApplications().length) return;
      try {
        for (const [key, value] of await rankJobsForReview(jobs, profile)) reviewPriorities.set(key, value);
      } catch (error) {
        rankingAvailable = false;
        console.warn(`  ! semantic pre-ranking unavailable: ${(error as Error).message}`);
      }
    };
    /**
     * A listing already known to be outside this run's scope fills no slot:
     * an employer-sites-only run counted SEEK Quick Apply recommendations as
     * promising, stopped before any job-title search, and then filtered 123
     * of them out as "outside run scope", so new search terms were never searched.
     */
    const isPromising = (job: JobListing): boolean =>
      passesListingAge(job, config.rules.maxAgeDays) && !priorRejections.has(listingKey(job)) && !(job.applicationMode && job.applicationMode !== 'unknown' && outsideScope(job.applicationMode))
      && (!rankingAvailable || (reviewPriorities.get(reviewKey(job))?.priority ?? 0) >= priorityFloor);

    // Sign in before querying date-filtered searches. Homepage recommendations
    // have no date filter and are deliberately not part of automatic discovery.
    const targeted: Array<{ job_id: string; title: string; company: string }> = JSON.parse(process.env.TARGET_SEEK_JOBS ?? '[]');
    const targetedIndeed: typeof targeted = JSON.parse(process.env.TARGET_INDEED_JOBS ?? '[]');
    const seeded = discoverySeeds(process.env.DISCOVERY_SEED_JOBS_JSON ? JSON.parse(process.env.DISCOVERY_SEED_JOBS_JSON) : undefined);
    if (repairTarget && (!repairTarget.id || !repairTarget.url || !repairTarget.title || !repairTarget.company
      || !repairTarget.platform || platforms.length !== 1 || platforms[0].id !== repairTarget.platform)) throw new Error('Invalid repair retry target.');
    const selectedAccepted: JobListing[] = [];
    for (const platform of platforms) {
      if (runDeadline.reached) break;
      const adapter = approvals.length || repairTarget ? applicationAdapter(platform.id) : ADAPTERS.get(platform.id);
      if (!adapter) {
        console.warn(`  No adapter registered for ${platform.label} — skipping.`);
        continue;
      }
      try {
        await adapter.assertSignedIn(page);
        if (runDeadline.reached) break;
        console.log(adapter.apiDiscovery ? `${adapter.label} public job feed enabled.` : adapter.sessionOptional ? `${adapter.label} beta search enabled.` : `${adapter.label} session OK.`);
      } catch (error) {
        console.log(`\n⚠ ${adapter.label}: ${(error as Error).message}`);
        console.log(`  Skipping ${adapter.label} for this run.${platforms.length > 1 ? ' Continuing with the other platform(s).' : ''}`);
        continue;
      }
      active.push(adapter);

      if (approvals.length) {
        targetedAdapters.add(adapter.id);
        selectedAccepted.push(...ingest(approvals.filter(item => (item.job.platform ?? 'seek') === adapter.id)
          .map(item => isApplicationOnlyPlatform(adapter.id)
            ? { ...item.job, applicationUrl: item.formUrl || item.job.applicationUrl, applicationMode: 'external' as const, source: 'chosen' as const }
            : { ...item.job, source: 'chosen' as const }), adapter));
        continue;
      }

      if (boardTarget) {
        targetedAdapters.add(adapter.id);
        selectedAccepted.push(...ingest([await readNativeBoardTarget(page, boardTarget)], adapter));
        continue;
      }

      if (doSync && adapter.id === 'seek') {
        const added = await syncFromSeek(page);
        index = new AppliedIndex();
        console.log(`Seeded ${added} existing applications from SEEK history.`);
      }
      if (repairTarget) {
        targetedAdapters.add(adapter.id);
        const original: JobListing = { ...repairTarget, source: 'search', fitReview: undefined };
        const stub = isApplicationOnlyPlatform(adapter.id) ? { ...original, applicationMode: 'external' as const } : await adapter.fetchJobDetail(page, original);
        selectedAccepted.push(...ingest([stub], adapter));
        console.log('  Repair retry: one original listing; normal fit, scope and duplicate checks still apply.');
        continue;
      }

      const boardTargets=adapter.id==='seek'?targeted:adapter.id==='indeed'?targetedIndeed:[];
      if (boardTargets.length) {
        targetedAdapters.add(adapter.id);
        const targetedJobs: JobListing[] = [];
        for (const target of boardTargets.slice(0, 10)) {
          if (runDeadline.reached) break;
          const id = target.job_id;
          if (!(adapter.id==='indeed'?/^[a-f0-9]{16}$/i:/^\d{6,12}$/).test(id) || !target.title || !target.company) throw new Error('Invalid targeted job metadata.');
          targetedJobs.push(await adapter.fetchJobDetail(page, {
            id, title: target.title, company: target.company, location: '', platform: adapter.id,
            url: adapter.id==='indeed'?`https://au.indeed.com/viewjob?jk=${id}`:`https://www.seek.com.au/job/${id}`,
          }));
        }
        selectedAccepted.push(...ingest(targetedJobs, adapter));
        console.log(`  Targeted retry: ${boardTargets.length} listing(s); normal fit, scope and duplicate checks still apply.`);
        continue;
      }
      if (adapter.id === 'seek' && seeded.length) {
        selectedAccepted.push(...ingest(seeded, adapter));
        console.log(`  Discovery leads: ${seeded.length} listing(s); live details, fit, salary, exclusions and duplicate checks still apply. Normal search continues.`);
      }
    }

    if (!active.length) {
      console.log('No enabled platform has a working session this run. Nothing to do — sign in and try again.');
      return;
    }
    publishSearchProgress();
    /**
     * Skipped jobs the candidate said they would have applied to (the
     * dashboard's Skipped view), opened again this run as their choice.
     * Everything but the fit check still applies on the way in and at the
     * form: already applied, scope, age, a security check, the board's form.
     */
    const chosen = chosenListings(loadReviewVerdicts(), { includeSavedChoices: process.env.INCLUDE_SAVED_CHOICES !== 'false' });
    for (const adapter of active) {
      const mine = chosen.filter((job) => job.platform === adapter.id);
      if (!mine.length || targetedAdapters.has(adapter.id)) continue;
      const accepted = ingest(mine, adapter);
      selectedAccepted.push(...accepted);
      if (accepted.length) console.log(`  ${adapter.label}: ${accepted.length} skipped job(s) you chose to apply to after all`);
    }
    await rankNew(selectedAccepted);

    type SearchStream = {
      adapter: PlatformAdapter;
      keyword: string;
      scope?: DiscoverySearch;
      total: number;
      pages: number;
      seen: Set<string>;
      ended?: 'end' | 'age' | 'repeat';
      exhausted: boolean;
    };
    const terms = config.keywords.length ? config.keywords : [config.targetRole];
    const searchAdapters = active.filter((adapter) => !targetedAdapters.has(adapter.id));
    // Boards take turns, so one board's polite gap is spent searching the other.
    const streams: SearchStream[] = terms.flatMap((keyword) => searchAdapters.flatMap((adapter) =>
      (adapter.apiDiscovery && !adapter.scopedSearch ? [undefined] : discoverySearches(config.search, config.rules)).map(scope => ({
        adapter, keyword, scope, total: 0, pages: 0, seen: new Set<string>(), exhausted: false,
      }))));

    /** Unknown cards can still resolve in scope. Do not let feed certainty
     * outrank the matching agent's current discovery priority. */
    const scopeRank = (job: JobListing): number => {
      if (runScope() === 'all') return 0;
      if (!job.applicationMode || job.applicationMode === 'unknown') return 0; // the board's panel will say
      return outsideScope(job.applicationMode) ? 2 : 0;
    };
    const hostedFirst = (job: JobListing): number => job.applicationMode === 'hosted' ? 0 : 1;
    /**
     * Prefer board recommendations within the same discovery-quality band.
     * A weak recommendation must not consume the last review slots while
     * the matching agent has identified promising search results.
     */
    const reviewOrder = (a: JobListing, b: JobListing) => {
      const scoped = scopeRank(a) - scopeRank(b);
      if (scoped) return scoped;
      if (a.source === 'chosen' || b.source === 'chosen') return a.source === b.source ? 0 : a.source === 'chosen' ? -1 : 1;
      const known = Number(priorRejections.has(listingKey(a))) - Number(priorRejections.has(listingKey(b)));
      if (known) return known;
      const priority = discoveryReviewOrder({ priority: reviewPriorities.get(reviewKey(a))?.priority ?? 0,
        hosted: a.applicationMode === 'hosted', recommended: a.source === 'recommended' },
      { priority: reviewPriorities.get(reviewKey(b))?.priority ?? 0,
        hosted: b.applicationMode === 'hosted', recommended: b.source === 'recommended' }, priorityFloor);
      if (priority) return priority;
      return runScope() === 'all' ? 0 : Number(!a.applicationMode || a.applicationMode === 'unknown') - Number(!b.applicationMode || b.applicationMode === 'unknown');
    };

    const isHostedBoard = (id: PlatformId) => id === 'seek' || id === 'indeed';
    const boardStreams = streams.filter(stream => isHostedBoard(stream.adapter.id));
    const fallbackStreams = streams.filter(stream => !isHostedBoard(stream.adapter.id));
    const startedBoards = new Set<PlatformId>();
    const hasPages = (stream: SearchStream) => !stream.exhausted && !blockedPlatforms.has(stream.adapter.id);
    let nextBoard = 0;
    let nextFallback = 0;
    let triedBoardContinuation = false;
    let lastSearchWasBoard = true;
    /** Whether the job-title searches have pages they have not read yet. */
    const searchesLeft = () => streams.some(hasPages);
    const boardSearchesLeft = () => boardStreams.some(hasPages);
    const discoveryLeft = () => searchesLeft();
    /** Give SEEK and Indeed a first pass and a continuation. When another
     * search is needed, alternate the two groups so a long tail of board
     * pages cannot consume every remaining discovery turn. */
    const searchNextBatch = async (): Promise<void> => {
      if (runDeadline.reached) return;
      const firstBoardPass = boardStreams.some(stream => hasPages(stream) && !startedBoards.has(stream.adapter.id));
      const useFallback = canSearchFallback() && fallbackStreams.some(hasPages)
        && (!boardSearchesLeft() || (!firstBoardPass && triedBoardContinuation && lastSearchWasBoard));
      const lane = useFallback ? fallbackStreams : boardStreams;
      let stream: SearchStream | undefined;
      for (let turn = 0; turn < lane.length; turn++) {
        const candidate = lane[(useFallback ? nextFallback++ : nextBoard++) % lane.length];
        if (!hasPages(candidate) || (!useFallback && firstBoardPass && startedBoards.has(candidate.adapter.id))) continue;
        stream = candidate;
        break;
      }
      if (!stream) return;
      const current = stream;
      lastSearchWasBoard = !useFallback;
      if (!useFallback) {
        if (startedBoards.has(current.adapter.id)) triedBoardContinuation = true;
        startedBoards.add(current.adapter.id);
      }
      const pageNumber = current.pages + 1;
      if (current.adapter.apiDiscovery && !streams.some(other => other.adapter === current.adapter && other.pages)) {
        console.log(`${current.adapter.label} public job feed ready.`);
      }
      let batch: Awaited<ReturnType<PlatformAdapter['search']>>;
      try {
        batch = await readPlatform(current.adapter.id, async () => {
          await sitePacer.ready(current.adapter.id);
          if (runDeadline.reached) return [];
          try {
            return await measured(
              'discovery',
              () => current.adapter.search(page, current.keyword, pageNumber, current.scope),
              { platform: current.adapter.id },
            );
          } finally {
            sitePacer.done(current.adapter.id, config.limits.searchDelayMs, config.limits.searchDelayMs * 1.8);
          }
        });
      } catch (error) {
        // A search that fails ends that search, not the run.
        current.exhausted = true;
        if (isVerificationWall(error)) blockPlatform(current.adapter, error);
        else console.warn(`  ! ${current.adapter.label} search for "${current.keyword}" failed: ${(error as Error).message}`);
        return;
      }
      const results = Array.isArray(batch) ? batch : batch.jobs;
      current.pages++;
      current.total += results.length;
      current.ended = Array.isArray(batch)
        ? discoveryBatchEnd(results, current.seen, config.rules.maxAgeDays, current.adapter.newestFirst === true)
        : batch.hasMore ? undefined : 'end';
      current.exhausted = Boolean(current.ended);
      const previousFound = seen.size;
      await rankNew(ingest(results, current.adapter));
      console.log(
        `  [${current.adapter.label}] "${current.keyword}" → ${current.total} results` +
        (current.scope ? ` · ${current.scope.label}` : '') +
        (current.pages > 1 ? ` (${current.pages} pages)` : '') +
        (current.ended === 'age' ? ' · listing-age cutoff reached' : ''),
      );
      if (seen.size !== previousFound) console.log(`${seen.size} unique listings discovered across ${active.length} platform(s).`);
    };

    /** New batches were ranked as they arrived; sort the combined queue once. */
    shortlist.sort(reviewOrder);

    /** Refill only when the current promising jobs have been reviewed. Every
     * search resumes its own page; the existing review and application budgets
     * decide when the pipeline ends, rather than an up-front discovery buffer. */
    let searchResumed = false;
    const searchMore = async (): Promise<void> => {
      if (!searchResumed) {
        searchResumed = true;
        console.log('\n  Suitable jobs ran short, so the job-title search continues.');
      }
      const before = shortlist.length;
      await searchNextBatch();
      const added = shortlist.splice(before).sort(reviewOrder);
      shortlist.push(...added);
      shortlist.sort(reviewOrder);
      console.log(`  Search batch: ${added.length} new listing(s) to review.`);
    };
    // Incremental discovery owns the persistent search page. Recheck
    // the queue after acquiring it: another worker may already have refilled it.
    const discoveryMutex = new AsyncMutex();
    const refillReviews = (accept: (job: JobListing) => boolean) => discoveryMutex.run(async () => {

      if (!hasPromisingUnreviewed(accept) && canSearchMore()) {
        if (pendingFits.some(item => accept(item.job))) {
          await flushFits();
          if (candidates.some(candidate => accept(candidate.job))) return;
        }
        await showLiveActivity({ phase: 'waiting', detail: 'Finding more job listings.' }, page);
        try { await searchMore(); }
        finally { await showLiveActivity({ phase: 'waiting', detail: 'Looking for the next matching job.' }); }
      }
    });
    console.log(`${shortlist.length} after dedupe + age/company filters (pre-ranked).\n`);

    /**
     * Review and applying run as one pipeline rather than two phases.
     *
     * Applying used to wait until every listing had been opened and reviewed,
     * and each application was then followed by a 25–70 s pause doing nothing.
     * Measured over ten days that put the first submission ~7 minutes into a
     * run, and the pauses plus the reading time of listings made up about half
     * of all run time. Now the first job that qualifies is applied for as soon
     * as it is known, and the pause after each application is spent reading the
     * next listings — what a person does between applications anyway. The
     * pacing is unchanged: every listing still gets its reading pause and every
     * submission its full cooldown; they simply overlap.
     *
     * The same models make the same decisions. Only the order in which
     * qualified jobs are taken changes: best of those reviewed so far, rather
     * than best of all. The queue is pre-ranked and board recommendations come
     * first, so the best candidates are reviewed first, and the run cap is
     * rarely what ends a run (about 1.4 submissions per run over ten days).
     */
    const candidates: Array<{ job: JobListing; score: number; why: string; reasons: string[];retry?:TechnicalRetryCandidate }> = [];
    const applicationTarget=Math.min(config.limits.maxApplicationsPerRun,Math.max(0,config.limits.maxApplicationsPerDay-index.appliedToday()));
    const duplicateReviews = new DuplicateReviewQueue();
    const preparedKeys = new Set<string>();
    const uncertainKeys = new Set<string>();
    let busyWorkers = 0;
    let busyHostedWorkers = 0;
    let applied = 0;
    let prepared = 0;
    let rehearsed = 0;
    const applicationLimit = new AbortController();
    const limitReached = () => runDeadline.reached || !searchOnly && (
      applied + prepared + (config.dryRun && process.env.REHEARSE === 'true' ? rehearsed : 0) >= config.limits.maxApplicationsPerRun
      || index.appliedToday() >= config.limits.maxApplicationsPerDay);
    const workWaiters = new Set<() => void>();
    const workChanged = () => { for (const resolve of workWaiters) resolve(); workWaiters.clear(); };
    runDeadline.onReached(() => { applicationLimit.abort(); workChanged(); });
    const pendingFits: Array<{
      job: JobListing;
      score: number;
      scoreReasons: string[];
      adapter: PlatformAdapter;
      settled: boolean;
      fitPromise: Promise<{
        fit?: Awaited<ReturnType<typeof assessFit>>;
        error?: string;
      }>;
    }> = [];
    /** Once a board presents a CAPTCHA, later detail pages would be the same wall. */
    const reviewBlockedPlatforms = blockedPlatforms;
    /** Per-platform friction streaks — a wall on one board never stops the other. */
    const frictionStreak = new Map<PlatformId, number>();
    const abortedPlatforms = new Set<PlatformId>();
    /** A board stopped for this run: walled during search or review, or rate-limited while applying. */
    const stoppedPlatform = (platform: PlatformId) => blockedPlatforms.has(platform) || abortedPlatforms.has(platform);

    /** Turns one finished fit check into a candidate, or a logged skip. */
    const settleFit = (item: (typeof pendingFits)[number], { fit, error }: { fit?: Awaited<ReturnType<typeof assessFit>>; error?: string }) => {
      const position = pendingFits.indexOf(item);
      // Concurrent reviewers can await the same finished model call. Consume
      // it exactly once; splice(-1) would otherwise remove an unrelated check.
      if (position < 0) return;
      pendingFits.splice(position, 1);
      workChanged();
      if (limitReached()) return;
      if (qualified >= candidateCap) return;
      const { job, score, scoreReasons, adapter } = item;
      if (skipExistingApplication(job)) {
        restoreReviewSlot(job, false);
        return;
      }
      if (error) {
        restoreReviewSlot(job, false);
        console.warn(`  ! fit check failed for ${job.company}: ${error}`);
        logOutcome({
          status: 'error',
          jobId: job.id,
          error: `Fit check failed: ${error}`,
          title: job.title,
          company: job.company,
        });
        return;
      }

      if (fit?.reviewReused) restoreReviewSlot(job, false);

      if (fit?.duplicateReview?.decision === 'duplicate') {
        restoreReviewSlot(job, false);
        bump('already applied');
        logOutcome({ status: 'already-applied', jobId: job.id, reason: fit.duplicateReview.reason,
          title: job.title, company: job.company, url: job.url });
        return;
      }

      if (fit?.companyExclusionCheck?.decision === 'uncertain') {
        bump('employer identity unresolved');
        logOutcome({status:'error',jobId:job.id,title:job.title,company:job.company,error:fit.reason});
        return;
      }

      let why = scoreReasons.join('; ');
      let decisionReasons = scoreReasons;
      if (fit) {
        metric('fit-decision', 0, { jobId: job.id, decision: fit.decision });
        if (fit.injectionSuspected) console.warn(`  ! injection-shaped text in ${job.company} — ignored`);
        if (!fit.shouldApply) {
          console.log(`  ✗ ${score} · ${job.title} @ ${job.company} — ${fit.reason}`);
          bump(fit.companyExclusionCheck?.decision === 'excluded' ? 'excluded company' : fit.decision === 'uncertain' ? 'fit needs clarification' : 'fit mismatch');
          logOutcome({
            status: 'skipped',
            jobId: job.id,
            reason: `Fit check (${fit.decision}): ${fit.reason}`,
            title: job.title,
            company: job.company,
            // The Skipped view links each one, so the candidate can read the listing the check read.
            url: job.url,
            ...(fit.decision === 'skip' && !fit.companyExclusionCheck ? { reviewCache: reviewCacheMetadata(job, 'fit-mismatch', reviewContext, REVIEW_TTL.fit) } : {}),
          });
          return;
        }
        why = fit.reason;
        decisionReasons = fit.evidence;
      } else {
        bump('matching review unavailable');
        return; // Never replace missing suitability review with heuristic scoring.
      }

      const semanticScore = fit?.matchScore ?? score;
      const contentFingerprint = reviewContentFingerprint(job);
      if (fit && contentFingerprint) job.fitReview = { score: fit.matchScore, reason: fit.reason, evidence: fit.evidence,
        ...(fit.roleFitCheck ? { roleFitCheck: fit.roleFitCheck } : {}),
        ...(fit.workArrangementCheck ? { workArrangementCheck: fit.workArrangementCheck } : {}),
        contentFingerprint, contextFingerprint: reviewContext };
      candidates.push({ job, score: semanticScore, why, reasons: decisionReasons });
      workChanged();
      qualified++;
      publishSearchProgress();
      console.log(
        `  ✓ ${semanticScore} · ${job.title} @ ${job.company} (${job.location}) [${adapter.label}]` +
          (job.source === 'recommended' ? ' · Recommended' : '') +
          (job.strongApplicant ? ' · SEEK: strong applicant' : ''),
      );
    };

    /** Settles every fit check that has already answered, without waiting on any. */
    const settleAnswered = async () => {
      for (const item of pendingFits.filter((candidate) => candidate.settled)) settleFit(item, await item.fitPromise);
    };

    /**
     * Fit checks do not touch the browser, so a few run while the next detail
     * pages load. Waits for the first to answer; bounded so a burst cannot
     * trip rate limits.
     */
    const flushFits = async () => {
      if (limitReached() || !pendingFits.length) return;
      const decision = await Promise.race(pendingFits.map(async (item) => ({ item, result: await item.fitPromise })));
      settleFit(decision.item, decision.result);
    };

    const reviewClaimed = new Set<string>();
    const hasUnreviewed = (accept: (job: JobListing) => boolean = () => true) =>
      shortlist.some(job => !reviewClaimed.has(reviewReservationKey(job)) && accept(job));
    const hasPromisingUnreviewed = (accept: (job: JobListing) => boolean = () => true) =>
      hasUnreviewed(job => accept(job) && isPromising(job) && !stoppedPlatform(job.platform ?? 'seek'));
    let evaluated = 0;
    let reviewStopped = false;
    let workersRemaining = 1;
    const activeReviews = new Set<Promise<void>>();
    const readingListings = new Set<JobListing>();
    const reviewReservations = new Set<string>();
    const reviewReservationKey = (job: JobListing) => `${job.platform ?? 'seek'}:${job.id}`;
    /** Unusable reviews and late duplicate discoveries must leave room for another new job. */
    const restoreReviewSlot = (job: JobListing, completed: boolean) => {
      if (!reviewReservations.delete(reviewReservationKey(job))) return;
      evaluated--;
      if (completed) {
        qualified--;
        publishSearchProgress();
        console.log(`  Review slot restored: ${job.title} @ ${job.company}`);
      }
      if (qualified < candidateCap && evaluated < config.limits.maxEvaluations) reviewStopped = false;
      workChanged();
    };
    const reviewDone = () => limitReached() || reviewStopped || (!hasUnreviewed() && !discoveryLeft());
    /** Nothing left to review and no fit check still out. */
    const reviewExhausted = () => limitReached() || (reviewDone() && !pendingFits.length && !activeReviews.size);
    const isHostedBoardJob = (job: JobListing) => isHostedBoard(job.platform ?? 'seek')
      && job.applicationMode === 'hosted' && !stoppedPlatform(job.platform ?? 'seek');
    const hostedWorkPending = () => candidates.some(candidate => isHostedBoardJob(candidate.job))
      || hasPromisingUnreviewed(isHostedBoardJob)
      || [...readingListings].some(isHostedBoardJob)
      || pendingFits.some(item => isHostedBoardJob(item.job));
    // An idle second worker must not open employer feeds while the first can
    // still satisfy the run with hosted work. Its progress wakes the idle worker.
    const canSearchFallback = () => searchOnly || (!busyHostedWorkers && !hostedWorkPending());
    const canSearchMore = () => boardSearchesLeft() || (canSearchFallback() && fallbackStreams.some(hasPages));

    /** Reviews the next listing in the pre-ranked queue. */
    const jobLabel = (job: JobListing) => `${job.title} @ ${job.company}`;
    const reviewNext = async (reviewPage: Page, accept: (job: JobListing) => boolean): Promise<void> => {
      if (reviewDone()) return;
      if (qualified >= candidateCap) {
        reviewStopped = true;
        return;
      }
      // Checked before the listing is opened: the job that trips the cap no longer pays for a page load first.
      if (evaluated >= config.limits.maxEvaluations) {
        // These slots may still be in flight and can be returned on failure.
        // Report exhaustion once, from the final settled run summary.
        reviewStopped = true;
        return;
      }
      const stub = shortlist.find(job => !reviewClaimed.has(reviewReservationKey(job)) && accept(job));
      if (!stub) {
        await refillReviews(accept);
        return;
      }
      if (!isPromising(stub) && !hasPromisingUnreviewed(accept) && searchesLeft()) { await refillReviews(accept); return; }
      if (priorRejections.has(listingKey(stub)) && searchesLeft()) { await refillReviews(accept); return; }
      reviewClaimed.add(reviewReservationKey(stub));
      const adapter = applicationAdapter(stub.platform ?? 'seek');
      if (!adapter || reviewBlockedPlatforms.has(adapter.id) || abortedPlatforms.has(adapter.id)) return;
      // History may have changed since discovery while another application was sent.
      if (skipExistingApplication(stub)) return;
      if (stub.applicationMode && stub.applicationMode !== 'unknown' && outsideScope(stub.applicationMode)) {
        bump('outside run scope');
        return;
      }
      // Claim capacity before the first await. Page reads now overlap, but the
      // evaluation allowance remains one run-wide budget. Unusable reads return
      // their reservation in finally, including navigation failures and walls.
      const previouslyReviewed = Boolean(completedReview(stub, strictReviewContext));
      const revalidating = priorRejections.has(listingKey(stub)) || previouslyReviewed;
      if (!revalidating) { evaluated++; reviewReservations.add(reviewReservationKey(stub)); }
      let retained = false;
      readingListings.add(stub);
      try {
        await readPlatform(adapter.id, async () => {
          if (limitReached()) return;
          let job: JobListing;
          // A search just made on this board still has its gap to run out.
          await sitePacer.ready(adapter.id);
          if (limitReached()) return;
          try {
            job = await measured('detail', () => adapter.fetchJobDetail(reviewPage, stub), { jobId: stub.id });
          } catch (error) {
            if (isVerificationWall(error)) blockPlatform(adapter, error);
            else console.warn(`  ! ${jobLabel(stub)}: the listing could not be opened (${(error as Error).message})`);
            return;
          }

          if (limitReached()) return;
          // Board history includes applications made by hand or on another device.
          // Check it before reading pauses and fit/model calls; an early return
          // gives the temporary evaluation reservation back to the run.
          if (skipExistingApplication(job)) return;
          if (unchangedApplicationSkip(job)) return;

          // Resolve run scope as soon as the listing CTA is known. In particular,
          // do not make a page-judgement model call or simulate reading time for an
          // employer-site redirect in an Indeed-hosted-only run.
          if (job.applicationMode === 'external' && !config.allowExternalApply) {
            const destination = job.applicationUrl ?? 'employer site';
            console.log(`  ↪ off-platform (${destination}) — skipped before AI fit review`);
            bump('external application disabled');
            logOutcome({
              status: 'off-platform',
              jobId: job.id,
              redirectedTo: destination,
              title: job.title,
              company: job.company,
              reviewCache: reviewCacheMetadata(job, 'external', reviewContext, REVIEW_TTL.external),
            });
            return;
          }

          if (job.applicationMode && job.applicationMode !== 'unknown' && outsideScope(job.applicationMode)) {
            bump('outside run scope');
            logOutcome({
              status: 'skipped', jobId: job.id, reason: scopeSkipReason(), title: job.title, company: job.company,
              ...(job.applicationMode === 'external'
                ? { reviewCache: reviewCacheMetadata(job, 'external', reviewContext, REVIEW_TTL.external) }
                : {}),
            });
            return;
          }

          /**
           * Posting age and excluded employers are facts the listing states, so
           * they are checked before the reading pause, not after it. Many stubs
           * carry no age until the listing is open: over ten days 1,671 listings
           * waited out a 5–8 s pause and a page check only to be dropped as too old.
           */
          const excluded = deterministicExclusion(job);
          if (excluded) {
            bump(excluded.startsWith('excluded company:') ? 'excluded company' : 'listing age');
            logOutcome({ status: 'skipped', jobId: job.id, reason: excluded, title: job.title, company: job.company });
            return;
          }

          // No instruction/model call, reading pause or retained review slot
          // for an unchanged rejection, including description-only rechecks.
          if (!strictRules && !approvedApplication(stub) && stub.source !== 'chosen' && reviewCache.suppression(job, reviewContext)) {
            bump('unchanged rejection');
            console.log(`  - unchanged rejection: ${jobLabel(job)} (no AI review)`);
            return;
          }
          if (revalidating && !previouslyReviewed) {
            if (evaluated >= config.limits.maxEvaluations) { reviewStopped = true; return; }
            evaluated++;
            reviewReservations.add(reviewReservationKey(stub));
          }

          /**
           * Reading pace, not network pace. At 1–3 s a hundred job ads went by in
           * fifteen minutes, and Cloudflare challenges are partly rate-based — the
           * one that blocked a run appeared on a plain search page.
           */
          if (!adapter.apiDiscovery && !approvedApplication(stub) && !previouslyReviewed) await jitter(5000, 8000);
          if (limitReached()) return;

          /**
           * The page verdict is for a listing whose description did not come
           * through: it tells a wall from a slow page from a job that has gone.
           * A listing that loaded needs no verdict. It was asked of every listing,
           * a reasoning-model call each, and over ten days it found six jobs
           * already applied for — which the application step detects on its own.
           */
          if (!job.description && !(approvedApplication(job) && isApplicationOnlyPlatform(adapter.id))) {
            if (adapter.apiDiscovery) {
              bump('listing unavailable');
              logOutcome({ status: 'skipped', jobId: job.id, reason: 'The public job feed did not provide a description.', title: job.title, company: job.company, url: job.url });
              return;
            }
            const expected = `the ${adapter.label} job listing "${job.title}" at ${job.company}`;
            let verdict = await judgePage(reviewPage, expected);
            if (limitReached()) return;
            if (verdict.state === 'loading') {
              await jitter(3000, 5000);
              if (limitReached()) return;
              job = await measured('detail-retry', () => adapter.fetchJobDetail(reviewPage, stub), { jobId: stub.id });
              if (limitReached()) return;
              if (!job.description) verdict = await judgePage(reviewPage, expected);
              if (limitReached()) return;
            }

            if (!job.description) {
              if (WALL_STATES.has(verdict.state)) {
                const reason = `${verdict.state === 'captcha' ? 'CAPTCHA' : verdict.state === 'login' ? 'Login wall' : 'Verification gate'} before AI fit review — ${verdict.reason}`;
                console.log(`  ↷ ${adapter.label} unavailable before fit review — no AI review was sent`);
                bump(reason);
                reviewBlockedPlatforms.add(adapter.id);
                logOutcome({ status: 'skipped', jobId: job.id, reason, title: job.title, company: job.company });
                return;
              }
              console.log(`  ↷ ${job.title} @ ${job.company} — listing unavailable (${verdict.reason})`);
              bump('listing unavailable');
              logOutcome({ status: 'skipped', jobId: job.id, reason: `Listing unavailable: ${verdict.reason}`, title: job.title, company: job.company });
              return;
            }
          }

          // A loading retry can be the first read to reveal the board's applied marker.
          if (skipExistingApplication(job)) return;
          const ageExclusion = deterministicExclusion(job);
          if (ageExclusion) {
            bump('listing age');
            logOutcome({ status: 'skipped', jobId: job.id, reason: ageExclusion, title: job.title, company: job.company });
            return;
          }

          // Both reviewers share the same model concurrency ceiling. Recheck after
          // every await before starting another call; page reading stays parallel.
          while (!limitReached() && pendingFits.length >= config.limits.fitConcurrency) await flushFits();
          if (limitReached()) return;

          const heuristic = searchOnly ? scoreJob(job, profile) : null;
          const priority = reviewPriorities.get(reviewKey(job));
          const score = heuristic?.total ?? priority?.priority ?? 0;
          const scoreReasons = heuristic?.reasons ?? (priority?.reason ? [priority.reason] : []);
          /** The candidate's own call on a job the fit check skipped before; nothing to judge again. */
          const chosenFit: FitAssessment | null = stub.source === 'chosen' && !strictRules
            ? {
                decision: 'apply',
                shouldApply: true,
                matchScore: 100,
                reason: 'You chose to apply to this one after it was skipped.',
                evidence: ['Your call in the Skipped view'],
                injectionSuspected: false,
              }
            : null;
          const fitPromise = chosenFit
            ? Promise.resolve({ fit: chosenFit })
            : assessFit(job, profile).then(
                (fit) => ({ fit }),
                (error) => ({ error: (error as Error).message }),
              );
          const item = { job, score, scoreReasons, adapter, settled: false, fitPromise };
          void fitPromise.then(() => { item.settled = true; });
          pendingFits.push(item);
          retained = true;
          if (pendingFits.length >= config.limits.fitConcurrency) await flushFits();
        });
      } finally {
        readingListings.delete(stub);
        if (!retained) restoreReviewSlot(stub, false);
      }
    };

    /** Moves review on by one step: answered fit checks first, then the next listing, then a check still out. */
    const advanceReview = async (reviewPage: Page = page, accept: (job: JobListing) => boolean = () => true, waitForOther = true): Promise<boolean> => {
      if (limitReached()) return false;
      try {
        await settleAnswered();
        if (limitReached()) return false;
        const reviewReady = hasPromisingUnreviewed(accept) || (!searchesLeft() && hasUnreviewed(accept));
        if (!reviewDone() && (reviewReady || canSearchMore())) {
          if (hasUnreviewed(accept)) await showLiveActivity({ phase: 'reviewing', detail: 'Checking job listings and matching your profile.' }, reviewPage);
          const review = reviewNext(reviewPage, accept);
          activeReviews.add(review);
          try { await review; } finally { activeReviews.delete(review); }
        } else if (pendingFits.length) {
          await showLiveActivity({ phase: 'waiting', detail: 'Waiting for profile match checks.' });
          await flushFits();
        }
        else if (activeReviews.size && waitForOther) {
          // The last slot may still be reading a page. Wait for its result or
          // restored capacity rather than spinning or declaring the run done.
          void showLiveActivity({ phase: 'waiting', detail: 'Waiting for reviews already in progress.' });
          await Promise.race([...activeReviews].map(review => review.catch(() => {})));
        } else if (!reviewDone() && workersRemaining > 1 && waitForOther) {
          // Only the other platform has queued listings. Its progress (or exit)
          // wakes us; never borrow its browser page or review the same board twice.
          void showLiveActivity({ phase: 'waiting', detail: 'No matching job ready on this platform.' });
          await new Promise<void>(resolve => workWaiters.add(resolve));
        } else return false;
        return true;
      } finally {
        workChanged();
        publishSearchProgress();
        await showLiveActivity({ phase: 'waiting', detail: 'Looking for the next matching job.' });
      }
    };

    /** Prefer ready hosted applications, then the candidate's source and fit. */
    const preference = (a: (typeof candidates)[number], b: (typeof candidates)[number]) => {
      const hosted = hostedFirst(a.job) - hostedFirst(b.job);
      if (hosted) return hosted;
      const sourcePriority = Number(b.job.source === 'recommended') - Number(a.job.source === 'recommended');
      return sourcePriority || b.score - a.score;
    };
    /** Start a ready match without waiting for more searches or reviews. */
    const bestCandidate = (accept: (job: JobListing) => boolean = () => true) =>
      candidates.filter((c) => accept(c.job) && !stoppedPlatform(c.job.platform ?? 'seek')).sort(preference)[0];
    const takeCandidate = (accept: (job: JobListing) => boolean) => {
      const best = bestCandidate(accept);
      if (best) candidates.splice(candidates.indexOf(best), 1);
      return best;
    };
    let retryFallback:Promise<void>|undefined;
    const activateRetryFallback=async()=>{
      if(searchOnly || boardTarget || repairTarget || preparingApplications() || approvedApplications().length || limitReached() || !reviewExhausted()
        || candidates.some(candidate=>!candidate.retry))return;
      if(!retryFallback)retryFallback=(async()=>{
        const shortfall=retryShortfall(qualified,applicationTarget,applicationTarget);
        if(!shortfall)return;
        const batch=await claimTechnicalRetryFallback(shortfall,Math.max(0,config.limits.maxExternalPerDay-externalSubmitted));
        if(limitReached())return;
        for(const retry of batch){
          const job={...retry.job,source:'search' as const};
          if (isApplicationOnlyPlatform(job.platform ?? 'seek')) job.applicationMode = 'external';
          if(skipExistingApplication(job) || waitingOnCandidate(job) || stoppedPlatform(job.platform??'seek')
            || deterministicExclusion(job) || job.applicationMode&&job.applicationMode!=='unknown'&&outsideScope(job.applicationMode))continue;
          if (strictRules) {
            const mismatch = strictListingRejection(strictRules, job);
            if (mismatch) {
              bump('fit mismatch');
              logOutcome({status:'skipped',jobId:job.id,title:job.title,company:job.company,url:job.url,reason:mismatch});
              continue;
            }
            // A previously approved form cannot reuse a review of old preferences.
            let fresh: FitAssessment;
            try { fresh = await assessFit(job, profile); }
            catch (error) { console.warn('Saved match could not be rechecked:', (error as Error).message); continue; }
            if (!fresh.shouldApply || fresh.matchScore < config.rules.minScore || limitReached()) {
              bump('fit mismatch');
              logOutcome({status:'skipped',jobId:job.id,title:job.title,company:job.company,url:job.url,reason:fresh.reason});
              continue;
            }
            job.fitReview={score:fresh.matchScore,reason:fresh.reason,evidence:fresh.evidence,
              roleFitCheck:fresh.roleFitCheck,workArrangementCheck:fresh.workArrangementCheck,
              contentFingerprint:reviewContentFingerprint(job)!,contextFingerprint:reviewContext};
            candidates.push({job,score:fresh.matchScore,why:fresh.reason,reasons:fresh.evidence,retry});
            continue;
          }
          const saved=completedReview(job)?.assessment;
          const previous=saved ? {score:saved.matchScore,reason:saved.reason,evidence:saved.evidence,
            roleFitCheck:saved.roleFitCheck,workArrangementCheck:saved.workArrangementCheck}:job.fitReview;
          if(!previous)continue;
          job.fitReview={...previous,contentFingerprint:reviewContentFingerprint(job)??job.fitReview?.contentFingerprint??'',contextFingerprint:reviewContext};
          candidates.push({job,score:previous.score,why:previous.reason,reasons:previous.evidence,retry});
        }
        if(batch.length)console.log(`Retrying up to ${batch.length} saved matches after finding ${qualified} matching jobs online. No new matching reviews are needed.`);
        workChanged();
      })();
      await retryFallback;
    };

    const printSummary = () => {
      publishSearchProgress();
      console.log(`\n${seen.size} unique listings discovered across ${active.length} platform(s).`);
      if (!limitReached() && evaluated >= config.limits.maxEvaluations) {
        console.log(`  … evaluation cap (${config.limits.maxEvaluations}) reached`);
      }
      if (skips.size) {
        console.log('\nFiltered out:');
        for (const [reason, n] of [...skips].sort((a, b) => b[1] - a[1])) {
          console.log(`  ${String(n).padStart(3)} × ${reason}`);
        }
      }
      console.log(`\n${qualified} qualifying jobs.\n`);
      // A review cut short by the run cap is not a sparse search: the dashboard only renews search terms after a complete one.
      saveRunSummary(qualified, reviewExhausted() && !reviewStopped && !limitReached());
    };

    if (searchOnly) {
      while (!reviewExhausted()) await advanceReview();
      printSummary();
      console.table(
        [...candidates].sort(preference).map((c) => ({
          platform: c.job.platform ?? 'seek',
          score: c.score,
          title: c.job.title.slice(0, 40),
          company: c.job.company.slice(0, 28),
          location: c.job.location.slice(0, 24),
          age: c.job.ageDays,
          url: c.job.url,
        })),
      );
      return;
    }
    /**
     * A pause spent reviewing. A listing takes about ten seconds (the page and
     * its reading pause), so a new one is only started while at least that
     * much of the pause is left; whatever remains is then waited out.
     */
    const REVIEW_STEP_MS = 10_000;
    const pauseWhileReviewing = async (minMs: number, maxMs: number, reviewPage: Page, accept: (job: JobListing) => boolean) => {
      const until = Date.now() + Math.floor(minMs + Math.random() * (maxMs - minMs));
      while (!limitReached() && Date.now() < until - REVIEW_STEP_MS && !reviewExhausted()) {
        if (!await advanceReview(reviewPage, accept, false)) break;
      }
      const left = until - Date.now();
      if (left > 0 && !limitReached()) {
        try { await pause(left, undefined, { signal: applicationLimit.signal }); }
        catch (error) { if (!applicationLimit.signal.aborted) throw error; }
      }
    };
    /**
     * The pause before the next application. A cooldown only protects the
     * next interaction, so a run with nothing left to do does not wait it out.
     */
    const cooldown = async (full: boolean, reviewPage: Page, accept: (job: JobListing) => boolean) => {
      if (limitReached() || (reviewExhausted() && !bestCandidate(accept))) return;
      await pauseWhileReviewing(
        full ? config.limits.minDelayMs : config.limits.minNonSubmitDelayMs,
        full ? config.limits.maxDelayMs : config.limits.maxNonSubmitDelayMs,
        reviewPage,
        accept,
      );
    };
    // ---- apply -----------------------------------------------------------
    /** Today's confirmed employer submissions plus preparations made in this run. */
    let externalSubmitted = config.limits.externalAttemptsToday;
    const slots = new ApplicationSlots({ run: config.limits.maxApplicationsPerRun,
      day: config.limits.maxApplicationsPerDay, external: config.limits.maxExternalPerDay,
      appliedToday: () => index.appliedToday(),
      externalToday: config.limits.externalAttemptsToday });
    const employerAllowanceExhausted = 'No employer-site application allowance remains for this run.';
    const parallel = process.env.APPLICATION_WORKERS === '2' && active.some(adapter => adapter.id === 'seek')
      && active.some(adapter => adapter.id === 'indeed');
    const contexts: BrowserContext[] = [];
    // A missing context feature falls back before any application has started.
    if (parallel) {
      try { contexts.push(...await applicationWorkerContexts(ctx, 2)); }
      catch (error) { console.warn(`Parallel sessions unavailable; using one worker: ${(error as Error).message}`); }
    }
    const runWorker = async (applicationPage: Page, accept: (job: JobListing) => boolean) => {
      for (;;) {
        if (limitReached()) break;
        // An application deadline retires its outstanding browser work. Start
        // the next review/attempt in this same isolated worker session.
        {
          const previousPage = applicationPage;
          applicationPage = await applicationWorkerPage(previousPage);
          // Single-worker fallback discovery shares this page. Keep that
          // reference current as well; parallel discovery has its own page.
          if (page === previousPage) page = applicationPage;
        }
        await showLiveActivity({ phase: 'waiting', detail: 'Looking for the next matching job.' });
        // Each worker reads and applies on its own isolated page. Only fallback
        // discovery uses the persistent page; queue claims and budgets are shared.
        let next = await nextApplicationCandidate(() => takeCandidate(accept), reviewExhausted,
          () => advanceReview(applicationPage, accept), limitReached);
        if(!next && !limitReached()) {await activateRetryFallback();next=takeCandidate(accept);}
        if (!next) {
          if (limitReached()) break;
          // Another application may restore a review slot or produce new
          // candidates during its cooldown. Stay available until all are idle.
          if (busyWorkers) {
            // Do not yield between checking busyWorkers and registering the
            // wakeup: an observation update must not lose the last work signal.
            void showLiveActivity({ phase: 'waiting', detail: 'No matching job ready. Waiting for the other worker to finish or new jobs to become available.' });
            await new Promise<void>(resolve => workWaiters.add(resolve)); continue;
          }
          break;
        }
        busyWorkers++;
        const hostedWorker = isHostedBoardJob(next.job);
        if (hostedWorker) busyHostedWorkers++;
        let releaseDuplicateReview: (() => void) | undefined;

        try {
          const { job, score, reasons } = next;
          const retryApproval=next.retry?.approval;
          const selectedApproval=retryApproval??approvedApplication(job);
          if (strictRules) {
            const review = currentFitReview(job, profile);
            const reason = strictListingRejection(strictRules, job)
              ?? (!review || review.score < config.rules.minScore ? 'No eligible match was confirmed under the current instructions.' : undefined)
              ?? (selectedApproval?.email ? 'needs manual: Email application requires a written message.' : undefined);
            if (reason) {
              logOutcome({status:'skipped',jobId:job.id,title:job.title,company:job.company,url:job.url,reviewId:selectedApproval?.id,reason});
              continue;
            }
          }
          const attemptMetadata=(outcome?:ApplyOutcome):TechnicalAttempt=>({job:{...job,
            ...(outcome?.applicationUrl?{applicationUrl:outcome.applicationUrl}:{})},runId:process.env.OWTOMATE_RUN_START_ID??'',
            ...(selectedApproval?{approval:{id:selectedApproval.id,revision:selectedApproval.revision}}:{})});
          const platformId = job.platform ?? 'seek';
          const adapter = applicationAdapter(platformId);
          if (!adapter) continue;

          // A listing whose kind is already known and outside this run's scope is not attempted; an unknown one is left to the board's own panel to decide.
          if (job.applicationMode && job.applicationMode !== 'unknown' && outsideScope(job.applicationMode)) {
            logOutcome({ status: 'skipped', jobId: job.id, reason: scopeSkipReason(), title: job.title, company: job.company });
            continue;
          }

          // The matching stage resolves known aliases before either board's
          // applier starts. An unsuccessful earlier attempt leaves it eligible.
          releaseDuplicateReview = await duplicateReviews.enter(job);
          if (duplicateSubmissionKeys(job).some(key => uncertainKeys.has(key))) {
            restoreReviewSlot(job, true);
            logOutcome({ status: 'skipped', jobId: job.id, title: job.title, company: job.company, url: job.url,
              reason: 'An earlier submission to this application destination is unconfirmed. Check its status before retrying.' });
            continue;
          }
          if (applicationKeys(job).some(key => preparedKeys.has(key))) {
            restoreReviewSlot(job, true);
            bump('awaiting your confirmation');
            continue;
          }
          if (skipExistingApplication(job)) {
            restoreReviewSlot(job, true);
            continue;
          }
          if (waitingOnCandidate(job)) {
            restoreReviewSlot(job, true);
            bump('waiting for your answers');
            continue;
          }

          if (job.applicationMode === 'external') {
            if (externalSubmitted >= config.limits.maxExternalPerDay) {
              console.log(`  – skipped (${employerAllowanceExhausted}): ${job.title} @ ${job.company}`);
              logOutcome({ status: 'skipped', jobId: job.id, reason: employerAllowanceExhausted, title: job.title, company: job.company });
              continue;
            }
          }

          if (abortedPlatforms.has(platformId)) {
            console.log(`  – skipped (${adapter.label} stopped earlier this run after repeated friction): ${job.title} @ ${job.company}`);
            continue;
          }
          if (blockedPlatforms.has(platformId)) {
            console.log(`  – skipped (${adapter.label} hit a security check earlier this run): ${job.title} @ ${job.company}`);
            continue;
          }

          // A rehearsal's cap counts every application that reached its end, so one that somehow went out still stops it.
          const completed = prepared + (config.dryRun && process.env.REHEARSE === 'true' ? rehearsed + applied : applied);
          if (completed >= config.limits.maxApplicationsPerRun) {
            console.log(`\nRun cap of ${config.limits.maxApplicationsPerRun} reached.`);
            break;
          }
          if (index.appliedToday() >= config.limits.maxApplicationsPerDay) {
            console.log(`\nDaily cap of ${config.limits.maxApplicationsPerDay} reached.`);
            break;
          }

          await showLiveActivity({ phase: 'waiting', detail: 'Waiting for an application slot.' });
          const slot = await slots.acquire(job.applicationMode === 'external');
          if (!slot) {
            if (job.applicationMode === 'external' && !slots.overallLimitReached() && !limitReached()) {
              logOutcome({ status: 'skipped', jobId: job.id, reason: employerAllowanceExhausted, title: job.title, company: job.company });
              continue;
            }
            console.log('Shared application allowance is reached; this worker is finished.');
            break;
          }
          if (limitReached()) { slot.finish(false); break; }

          let finalOutcome: ApplyOutcome | undefined;
          let finalized = false;
          const finalize = () => {
            if (finalized) return;
            finalized = true;
            slot.finish(finalOutcome?.status === 'applied' || finalOutcome?.status === 'prepared');
            if (finalOutcome?.status === 'prepared') for (const key of applicationKeys(job)) preparedKeys.add(key);
            if (finalOutcome?.submitPressed && finalOutcome.status !== 'applied') for (const key of duplicateSubmissionKeys(job)) uncertainKeys.add(key);
            if (finalOutcome) recordUnconfirmedApplication(index, job, finalOutcome, score,
              job.fitReview?.evidence ?? reasons);
            releaseDuplicateReview?.();
            if (limitReached()) {
              applicationLimit.abort();
              workChanged();
            }
          };
          try {
            /**
             * A dead browser must not take the whole run's reporting with it. It is
             * unrecoverable (every later job would fail the same way), but the run
             * still has to say what it completed rather than dying with a stack
             * trace — and has to be explicit that this job was NOT submitted.
             */
            let outcome: ApplyOutcome;
            // Applying opens the board's listing again: a search just made there still has its gap to run out.
            if(!preparingApplications()){
              await showLiveActivity({ phase: 'waiting', detail: 'Pausing before opening this application.' });
              await sitePacer.ready(platformId);
            }
            if (limitReached()) break;
            console.log(`\n→ ${preparingApplications() ? 'Preparing' : 'Applying'}: ${job.title} @ ${job.company}`);
            await showLiveActivity({ phase: preparingApplications()?'reviewing':'applying', detail: preparingApplications()?`Preparing the cover letter for ${job.title} at ${job.company}`:`${job.title} at ${job.company}` }, applicationPage);
            if (limitReached()) break;
            try {
              const apply = () => measured('application', () => preparingApplications() && !strictRules?.approvedAnswers.size ? prepareMatchedJob(job,profile,{page:applicationPage}) : approvedApplication(job)?.email
                ? submitApprovedEmail(approvedApplication(job)!)
                : adapter.apply(applicationPage, job, profile, { onFriction: () => {} }), { jobId: job.id, platform: platformId });
              const reserveDestination = (external: boolean) => (!external || config.allowExternalApply) && slot.beforeSubmit(external);
              outcome = await withApprovedRetry(retryApproval, () => withApplicationAllowance(reserveDestination, apply));
            } catch (err) {
              const msg = (err as Error).message;
              const submitPressed = applicationFailureContext(err)?.submitPressed === true;
              finalOutcome = { status: 'error', jobId: job.id, error: msg, submitPressed };

              if (/Target page, context or browser has been closed|browser has disconnected|Target closed/i.test(msg)) {
                console.log(
                  `\n🛑 The browser closed mid-run — "${job.title} @ ${job.company}" submission was not confirmed.\n` +
                    `   Usual causes: the Chrome window was closed, another process killed it,\n` +
                    `   or a page became unavailable. The original error and browser state were captured before cleanup.`,
                );
                logOutcome({
                  status: 'error',
                  jobId: job.id,
                  error: 'The application browser became unavailable before submission was confirmed.',
                  submitPressed,
                  title: job.title,
                  company: job.company,
                  reviewId:selectedApproval?.id,
                  technicalAttempt:attemptMetadata(finalOutcome),
                });
                break;
              }
              console.log(submitPressed ? `  Submission not confirmed: ${msg}` : `  ✗ unexpected error: ${msg}`);
              logOutcome({ status: 'error', jobId: job.id, error: msg, submitPressed, title: job.title, company: job.company,reviewId:selectedApproval?.id,technicalAttempt:attemptMetadata(finalOutcome) });
              // It may have failed halfway through the board's form, so the next request still keeps its distance.
              await cooldown(false, applicationPage, accept);
              continue;
            }
            // Include email-confirmation outcomes as well as browser adapters.
            outcome = normaliseAttentionOutcome(outcome);
            finalOutcome = outcome;
            const rejectionCache = applicationRejectionCache(job, outcome, reviewContext);
            const applicationSkip = applicationSkips.remember(job, outcome, reviewContext);
            logOutcome({ ...outcome, title: job.title, company: job.company, url: outcome.status==='needs-human'&&outcome.accountAccess?outcome.url:job.url, reviewId: selectedApproval?.id,
              technicalAttempt:attemptMetadata(outcome),
              ...(applicationSkip ? { applicationSkip } : {}),
              ...(rejectionCache ? { reviewCache: rejectionCache } : {}) });
            // Accounts, sign-ins and documents added are the candidate's business whatever the outcome.
            for (const action of outcome.actions ?? []) console.log(`  ℹ ${action.detail}`);
            if (['applied', 'needs-human', 'skipped', 'error'].includes(outcome.status)) countHealth('attempted');
            if (outcome.status === 'applied') countHealth('applied');
            if (outcome.status === 'needs-human') countHealth('needsHuman');

            switch (outcome.status) {
              case 'prepared':
                prepared++;
                if (job.applicationMode === 'external') externalSubmitted++;
                console.log(`  Ready for confirmation: ${job.title} @ ${job.company}`);
                break;
              case 'applied':
                applied++;

                if (job.applicationMode === 'external') externalSubmitted++;
                if (applied === 1) metric('first-submission', performance.now() - startedAt);
                frictionStreak.set(platformId, 0);
                index.add({
                  jobId: job.id,
                  title: job.title,
                  company: job.company,
                  location: job.location,
                  url: job.url,
                  appliedAt: outcome.at,
                  ...(outcome.applicationUrl || job.applicationUrl ? { applicationUrl: outcome.applicationUrl ?? job.applicationUrl } : {}),
                  score: job.fitReview?.score ?? score,
                  platform: platformId,
                  salary: job.salary,
                  workArrangement: job.workArrangement,
                  ageDaysAtApply: job.ageDays,
                  coverLetter: outcome.coverLetter,
                  answers: outcome.answers,
                  ...(outcome.resume ? { resume: outcome.resume } : {}),
                  scoreReasons: job.source === 'recommended' ? [`${adapter.label} Recommended`, ...(job.fitReview?.evidence ?? reasons)] : job.fitReview?.evidence ?? reasons,
                  external: job.applicationMode === 'external',
                  ...(outcome.site ? { site: outcome.site } : {}),
                  ...(outcome.actions?.length ? { actions: outcome.actions } : {}),
                  submittedByMyasis: true,
                });
                if(retryApproval){
                  console.log('  ✅ saved application submitted');
                  if(process.connected)process.send?.({type:PREPAID_RETRY_SUBMITTED,reviewId:retryApproval.id},()=>{});
                }else console.log(`  ✅ submitted${outcome.prepaid ? ' [prepaid]' : job.applicationMode === 'external' ? ' [external]' : ''} (${Number.isFinite(config.limits.maxApplicationsPerRun) ? `${applied}/${config.limits.maxApplicationsPerRun}` : applied})`);
                break;
              case 'rehearsed':
                rehearsed++;
                console.log(`  🧪 rehearsed — form completed, submit withheld (DRY_RUN)${outcome.resume ? ` · resume "${outcome.resume}"` : ''}`);
                if (outcome.coverLetter) {
                  console.log(`\n     ── cover letter ──\n${outcome.coverLetter.replace(/^/gm, '     ')}\n`);
                }
                for (const a of outcome.answers) {
                  console.log(`     Q: ${a.question}\n     A: ${a.answer}`);
                }
                break;
              case 'off-platform':
                console.log(`  ↪ off-platform (${outcome.redirectedTo}) — skipped, nothing entered`);
                break;
              case 'already-applied':
                restoreReviewSlot(job, true);
                rememberExistingApplication({ ...job, applicationUrl: outcome.applicationUrl ?? job.applicationUrl }, outcome.reason);
                console.log(`  ↩ already applied — ${outcome.reason}`);
                break;
              case 'needs-human':
                console.log(`  ⏸ needs your answer: ${outcome.reason}\n     ${outcome.url}`);
                break;
              case 'skipped':
                console.log(outcome.submitPressed ? `  Submission not confirmed: ${outcome.reason}` : `  – skipped: ${outcome.reason}`);
                break;
              case 'error':
                console.log(outcome.submitPressed ? `  Submission not confirmed: ${outcome.error}` : `  ✗ error: ${outcome.error}`);
                break;
            }

            finalize();

            const completedAfter = prepared + (config.dryRun && process.env.REHEARSE === 'true' ? rehearsed : applied);
            if (completedAfter >= config.limits.maxApplicationsPerRun) {
              console.log(`\nRun cap of ${config.limits.maxApplicationsPerRun} reached.`);
              break;
            }
            if (index.appliedToday() >= config.limits.maxApplicationsPerDay) {
              console.log(`\nDaily cap of ${config.limits.maxApplicationsPerDay} reached.`);
              break;
            }
            /**
             * Full pacing after anything that may have reached the employer: a
             * confirmed submission, a verification wall, or a submit that was pressed
             * but never confirmed — that one may well have been sent, and used to get
             * only the short gap meant for attempts that transmitted nothing.
             */
            if(!preparingApplications()){
              await showLiveActivity({ phase: 'cooldown', detail: outcome.status === 'applied'
                ? 'Application submitted. Pausing before the next job.' : 'Pausing before the next job.' });
              await cooldown(outcome.status === 'applied' || Boolean(outcome.submitPressed), applicationPage, accept);
            }
          } finally {
            finalize();
          }
        } finally {
          releaseDuplicateReview?.();
          busyWorkers--;
          if (hostedWorker) busyHostedWorkers--;
          workChanged();
        }
      }
    };
    try {
      let workerPages: Page[] = [];
      if (contexts.length === 2) {
        try {
          workerPages = await Promise.all(contexts.map(context => context.newPage()));
          const sessions = await Promise.allSettled([ensureSignedIn(workerPages[0]), ensureIndeedSignedIn(workerPages[1])]);
          const failed = sessions.find(result => result.status === 'rejected');
          if (failed?.status === 'rejected') throw failed.reason;
        } catch (error) {
          await Promise.allSettled(contexts.map(context => context.close()));
          contexts.length = 0;
          workerPages = [];
          console.warn(`Parallel session validation failed; using the original single-worker session: ${(error as Error).message}`);
        }
      }
      console.log(`Application workers: ${contexts.length === 2 ? '2 (SEEK and Indeed/feeds, isolated sessions)' : '1'}`);
      if (contexts.length === 2) {
        workersRemaining = 2;
        configureLiveWorkers(config.dataDir, ['seek', 'indeed']);
        const runVisibleWorker = (id: 'seek' | 'indeed', workerPage: Page, accept: (job: JobListing) => boolean) =>
          withApplicationWorker(id, async () => {
            try {
              await showLiveActivity({ phase: 'starting', detail: 'Getting this worker ready.' });
              await runWorker(workerPage, accept);
            } finally {
              workersRemaining--;
              workChanged();
              await showLiveActivity({ phase: 'finished', detail: 'This worker has finished its work for this run.' });
            }
          });
        const results = await Promise.allSettled([
          runVisibleWorker('seek', workerPages[0], job => (job.platform ?? 'seek') === 'seek'),
          runVisibleWorker('indeed', workerPages[1], job => (job.platform ?? 'seek') !== 'seek'),
        ]);
        const failed = results.find(result => result.status === 'rejected');
        if (failed?.status === 'rejected') throw failed.reason;
      } else await runWorker(page, () => true);
    } finally {
      await Promise.allSettled(contexts.map(context => context.close()));
    }

    printSummary();

    console.log(preparingApplications() ? `\n=== Semi auto complete: ${prepared} application(s) ready for confirmation ===` : `\n=== Run complete: ${applied} new application(s) ===`);
    console.log(`Log: data/run-log.jsonl · Store: data/applied.json`);
  } finally {
    metric('run-total', performance.now() - startedAt);
    await closeBrowser(ctx);
  }
}

const disposeDeadline = runDeadline.listen();
main().catch((err) => {
  console.error(`\nFatal: ${err.message}`);
  process.exitCode = 1;
}).finally(disposeDeadline);
