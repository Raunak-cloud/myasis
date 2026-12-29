import type { Page } from 'patchright';
import type { ApplyOutcome, CandidateProfile, JobListing } from './types.js';
import { applyToJobWithAgent, type ApplyDeps } from './agent/apply-agent.js';
import { applyToIndeedJob } from './apply-indeed.js';
import { fetchJobDetail } from './discovery.js';
import { fetchJobDetailViaPanel as fetchIndeedDetail } from './discovery-indeed.js';
import { identifyDirectJob } from './direct-external.js';
import { assertExternalJobUrl, guardExternalNavigations } from './external-url.js';
import { jobBoardForUrl } from './job-board-url.js';
import { config } from './config.js';
import { outsideScope, scopeSkipReason } from './run-scope.js';
import { runApplicationAgent } from './agent/loop.js';
import { outcomeFromRun } from './agent/outcome.js';
import { refreshMatchedApplication } from './matched-application.js';
import { listingAgeDays } from './listing-age.js';
import { waitForChallengeToClear } from './browser.js';
import { browserDeadline, browserOperationTimeout, assertBrowserOperationActive } from './browser-deadline.js';
import type { DiscoverySearch } from './discovery-search.js';
import { joraSearchUrl, joraPosting, parseJoraSearch, parseJoraDetail, workinitiativesSource } from './jora.js';
import {applicationModelEnvironment} from './application-model.js';

async function openJora(page: Page, url: string, ready: string, allowEmpty = false): Promise<void> {
  await browserDeadline('Open Jora page', 30_000, async () => {
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: browserOperationTimeout() });
    if (response && response.status() >= 400) {
      const error = new Error(`Jora access failed (HTTP ${response.status()}).`);
      if ([403, 429].includes(response.status())) error.name = 'VerificationBlocked';
      throw error;
    }
    if (!await waitForChallengeToClear(page, browserOperationTimeout())) throw new Error('Jora security verification did not clear.');
    assertBrowserOperationActive();
    const content = page.locator(ready);
    const empty = page.getByText(/no jobs found|no matching jobs|0 jobs\b|could(?:n.t| not) find any jobs/i);
    await (allowEmpty ? content.or(empty) : content).first().waitFor({ state: 'attached', timeout: browserOperationTimeout() });
  });
}

export async function searchJora(page: Page, keyword: string, pageNum: number, scope?: DiscoverySearch): Promise<JobListing[]> {
  await openJora(page, joraSearchUrl(keyword, pageNum, config.rules.maxAgeDays, scope), '#jobresults', true);
  return parseJoraSearch(await page.content());
}

async function observedPublication(page: Page, title: string) {
  return page.evaluate((title) => {
    const normalize = (value: unknown) => String(value ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    const pending: unknown[] = [];
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      try { pending.push(JSON.parse(script.textContent ?? 'null')); } catch { /* Other structured metadata. */ }
    }
    let published: string | undefined;
    let expires: string | undefined;
    while (pending.length) {
      const value = pending.shift();
      if (Array.isArray(value)) { pending.push(...value); continue; }
      if (!value || typeof value !== 'object') continue;
      const item = value as Record<string, unknown>;
      const types = Array.isArray(item['@type']) ? item['@type'] : [item['@type']];
      if (types.some(type => String(type).toLowerCase() === 'jobposting') && normalize(item.title) === normalize(title)) {
        if (typeof item.datePosted === 'string') published = item.datePosted;
        if (typeof item.validThrough === 'string') expires = item.validThrough;
        break;
      }
      if (Array.isArray(item['@graph'])) pending.push(...item['@graph']);
    }
    if (!published) {
      // Read a labelled publication field in the advert, including career
      // sites that render such fields as adjacent label/value elements.
      const labels = [...document.querySelectorAll('time[datetime], [itemprop="datePosted"], dt, [class$="__label"]')];
      for (const label of labels) {
        const datePosted = label.getAttribute('itemprop') === 'datePosted';
        const siteDate = label.matches('[class$="__label"]') && label.parentElement?.classList.contains('field--date');
        if (!datePosted && !siteDate && !/^(?:date posted|posted(?: on)?|publication date|published(?: on)?)\s*:?$/i.test(label.textContent?.trim() ?? '')) continue;
        published = label.getAttribute('datetime') ?? label.getAttribute('content')
          ?? (datePosted ? label.textContent?.trim() : label.nextElementSibling?.textContent?.trim());
        if (published) break;
      }
    }
    const canonical = (value?: string, endOfDay = false) => {
      if (!value || !/^(?:\d{4}-\d{2}-\d{2}(?:T.*)?|\d{1,2}[ -][A-Za-z]{3,9}[ -]\d{4})$/.test(value)) return undefined;
      const calendarDate = /^\d{4}-\d{2}-\d{2}$/.test(value);
      const instant = calendarDate && endOfDay ? `${value}T23:59:59.999Z`
        : /^\d{1,2}[ -][A-Za-z]+[ -]\d{4}$/.test(value) ? `${value} UTC` : value;
      const time = Date.parse(instant);
      return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
    };
    return { listedAt: canonical(published), validThrough: canonical(expires, true) };
  }, title);
}

const workinitiativesHost = (host: string) => /^(?:www\.)?workinitiatives\.com\.au$/i.test(host);

function sameAdvertTitle(a: string, b: string): boolean {
  const formatted = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  return formatted(a) === formatted(b);
}

export async function fetchJoraDetail(page: Page, stub: JobListing): Promise<JobListing> {
  const source = joraPosting(stub.listingSourceUrl ?? stub.url);
  if (stub.platform !== 'jora' || source?.id !== stub.id) throw new Error('Invalid Jora listing identity.');
  const guard = await guardExternalNavigations(page.context(), { allowJobBoards: true });
  try {
    await openJora(page, source.url, '#job-view');
    const { job, redirect } = parseJoraDetail(await page.content(), stub);
    await browserDeadline('Open original Jora vacancy', 30_000, async () => {
      await page.goto(redirect, { waitUntil: 'domcontentloaded', timeout: browserOperationTimeout() });
      await page.waitForURL(url => url.hostname !== 'au.jora.com', { waitUntil: 'domcontentloaded', timeout: browserOperationTimeout() });
      if (!await waitForChallengeToClear(page, browserOperationTimeout())) throw new Error('The original vacancy requires security verification.');
      assertBrowserOperationActive();
      await page.locator('body').waitFor({ state: 'visible', timeout: browserOperationTimeout() });
    });
    let destination = page.url();
    const importedFrom = new URL(destination);
    const fromWorkinitiatives = workinitiativesHost(importedFrom.hostname);
    if (fromWorkinitiatives) {
      const original = workinitiativesSource(await page.content(), importedFrom, job.title);
      if (!original) throw new Error('The job repost did not provide a verifiable original vacancy URL.');
      const url = await assertExternalJobUrl(original);
      if (workinitiativesHost(new URL(url).hostname)) throw new Error('The job repost did not link to an original vacancy.');
      await browserDeadline('Read the original vacancy behind the job repost', 30_000, async () => {
        const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: browserOperationTimeout() });
        if (response && response.status() >= 400) throw new Error(`The original vacancy is unavailable (HTTP ${response.status()}).`);
        if (!await waitForChallengeToClear(page, browserOperationTimeout())) throw new Error('The original vacancy requires security verification.');
        assertBrowserOperationActive();
        await page.locator('body').waitFor({ state: 'visible', timeout: browserOperationTimeout() });
      });
      destination = page.url();
      if (workinitiativesHost(new URL(destination).hostname)) throw new Error('The original vacancy returned to the job repost.');
    }
    const board = jobBoardForUrl(destination);
    if (new URL(destination).hostname.endsWith('jora.com')) throw new Error('Jora did not open the original vacancy.');
    const originalStub = fromWorkinitiatives
      ? { ...job, location: '', workArrangement: undefined, teaser: undefined, salary: undefined, ageDays: undefined, listedAt: undefined }
      : job;
    let detail: JobListing;
    if (board === 'seek') {
      const id = new URL(destination).pathname.match(/^\/job\/(\d+)(?:\/|$)/)?.[1];
      if (!id) throw new Error('Jora did not resolve to a SEEK vacancy.');
      // Jora's au.seek.com referral is the same posting, but cookies belong
      // to SEEK's normal Australian host. Use the existing signed-in board.
      const native = new URL(`/job/${id}`, config.seekBase);
      native.search = new URL(destination).search;
      destination = native.href;
      detail = await fetchJobDetail(page, { ...originalStub, id, url: destination, applicationUrl: undefined, ageDays: undefined, listedAt: undefined });
    } else if (board === 'indeed') {
      const url = new URL(destination), id = url.searchParams.get('jk') ?? url.searchParams.get('vjk');
      if (!id || !/^[a-f0-9]{16}$/i.test(id)) throw new Error('Jora did not resolve to an Indeed vacancy.');
      detail = await fetchIndeedDetail(page, { ...originalStub, id, url: destination, teaser: undefined, applicationUrl: undefined, ageDays: undefined, listedAt: undefined });
    } else {
      const identity = await identifyDirectJob(page);
      // Some destinations initially render only a loading shell or portal
      // title. Keep the full Jora posting evidence rather than replacing it
      // with generic navigation copy. The applying agent reads the live form.
      const sameTitle = sameAdvertTitle(identity.title, job.title);
      if (fromWorkinitiatives && (!sameTitle || !identity.description.trim())) {
        throw new Error('The original vacancy page does not identify this job or provide its description.');
      }
      detail = { ...originalStub, ...(sameTitle && identity.description.trim() ? identity : {}),
        company: !sameTitle || identity.company === new URL(destination).hostname ? job.company : identity.company,
        location: fromWorkinitiatives ? identity.location : identity.location || job.location,
        applicationMode: 'external', applicationUrl: destination };
    }
    const publication = await observedPublication(page, detail.title);
    if (publication.validThrough && Date.parse(publication.validThrough) < Date.now()) {
      throw new Error('The original vacancy is past its application deadline.');
    }
    if (publication.listedAt && Date.parse(publication.listedAt) <= Date.now()) {
      detail.listedAt = publication.listedAt;
      detail.ageDays = listingAgeDays({ listedAt: detail.listedAt });
    }
    if (fromWorkinitiatives && listingAgeDays(detail) === undefined) {
      throw new Error('The publication date could not be verified on the original vacancy.');
    }
    if (fromWorkinitiatives && !sameAdvertTitle(detail.title, job.title)) {
      throw new Error('The original vacancy title does not match the job repost.');
    }
    if (!detail.description?.trim()) throw new Error('The original vacancy description could not be read.');
    return { ...detail, id: stub.id, platform: 'jora', source: stub.source, listingSourceUrl: source.url,
      url: destination, applicationUrl: detail.applicationUrl ?? destination,
      ageDays: detail.ageDays ?? job.ageDays, listedAt: detail.listedAt ?? job.listedAt };
  } finally { await guard.stop(); }
}

export async function applyToJoraJob(page: Page, job: JobListing, profile: CandidateProfile, deps: ApplyDeps): Promise<ApplyOutcome> {
  // The coordinator checks original posting identities after discovery and
  // keeps its existing per-vacancy duplicate lock and application allowance.
  const board = jobBoardForUrl(job.url);
  if((board || jobBoardForUrl(job.applicationUrl??job.url)) && applicationModelEnvironment().FREE_EMPLOYER_GUEST_ONLY==='true')
    return {status:'skipped',jobId:job.id,reason:'Free Jora discovery supports direct employer applications only. This listing leads to a job board.'};
  if (board === 'seek') return applyToJobWithAgent(page, job, profile, deps);
  if (board === 'indeed') return applyToIndeedJob(page, job, profile, deps);
  if (!config.allowExternalApply) return { status: 'off-platform', jobId: job.id, redirectedTo: job.applicationUrl ?? job.url };
  if (outsideScope('external')) return { status: 'skipped', jobId: job.id, reason: scopeSkipReason() };
  if (config.dryRun && process.env.REHEARSE !== 'true') return { status: 'skipped', jobId: job.id, reason: 'Dry run — forms are not opened.' };
  let fresh: JobListing;
  try { fresh = await fetchJoraDetail(page, job); }
  catch (error) {
    return { status: 'skipped', jobId: job.id, reason: `Original listing could not be rechecked: ${(error as Error).message}` };
  }
  if (fresh.url !== job.url || fresh.applicationUrl !== job.applicationUrl) {
    return { status: 'skipped', jobId: job.id, reason: 'The original vacancy URL changed and needs a new duplicate check.' };
  }
  const refreshed = await refreshMatchedApplication(job, fresh, profile);
  if ('outcome' in refreshed) return refreshed.outcome;
  delete job.fitReview;
  Object.assign(job, refreshed.job);
  const before = new Set(page.context().pages());
  const guard = await guardExternalNavigations(page.context());
  try {
    if (page.url() !== (job.applicationUrl ?? job.url)) {
      await page.goto(job.applicationUrl ?? job.url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    }
    const run = await runApplicationAgent({ page, job, profile, log: line => console.log(line) });
    return outcomeFromRun(run, job.id, page.url(), deps.onFriction);
  } finally {
    for (const tab of page.context().pages()) if (tab !== page && !before.has(tab)) await tab.close().catch(() => {});
    await guard.stop();
  }
}
