import type { AppliedRecord, JobListing } from './types.js';
import { jobBoardForUrl } from './job-board-url.js';

// Exact displayed company and title, with punctuation and ordinary legal suffixes normalized.
export function companyTitleKey(job: Pick<JobListing, 'company' | 'title'>): string | undefined {
  const clean = (value: string) => value.normalize('NFKC').toLowerCase().replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const company = clean(job.company).replace(/\s+(?:pty ltd|pty limited|ltd|limited|incorporated|inc|llc)$/, '');
  const title = clean(job.title);
  return company && title ? JSON.stringify([company, title]) : undefined;
}

/** Preserve vacancy, tenant and routing parameters; omit attribution and
 * SEEK's per-candidate/job/session handoff token from identity only. Keep the
 * original browser URL intact for the employer's application-complete signal.
 * https://developer.seek.com/use-cases/apply-with-seek/send-application-complete-signal */
export function applicationUrlKey(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (!['https:', 'http:'].includes(url.protocol)) return null;
    url.hostname = url.hostname.replace(/^www\./, '');
    if (!/^#[/!]/.test(url.hash)) url.hash = '';
    for (const name of [...url.searchParams.keys()]) {
      if (/^utm_|^(?:fbclid|gclid|msclkid|seek-token)$/i.test(name)) url.searchParams.delete(name);
    }
    url.searchParams.sort();
    return url.href;
  } catch { return null; }
}

/** Some ATSs reuse /apply or /review for every vacancy. Such a URL identifies
 * a form template, not a vacancy: qualify it with listing context rather than
 * permanently blocking every other job at that employer. */
export function applicationFormKey(job: Pick<JobListing, 'company' | 'title' | 'location'>, raw: string): string | null {
  let canonical = applicationUrlKey(raw);
  if (!canonical) return null;
  const url = new URL(canonical);
  // Workday resumes a manually filled application at /apply. The optional
  // /applyManually entry step does not change its vacancy or approved content.
  // Preserve the career site, requisition path and every routing parameter;
  // never rewrite the original browser URL or normalize other providers.
  if (url.hostname.endsWith('.myworkdayjobs.com') && /\/job\/.+\/apply\/applyManually\/?$/.test(url.pathname)) {
    url.pathname = url.pathname.replace(/\/applyManually\/?$/, '');
    canonical = url.href;
  }
  const postingPath = /\/(?:jobs?|vacanc(?:y|ies)|requisitions?|positions?)\/[^/]+/i.test(url.pathname)
    || /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{18,}/i.test(url.pathname);
  const postingQuery = [...url.searchParams.keys()].some(key => /^(?:job|vacancy|requisition|position|posting)(?:id|_id|key)?$/i.test(key));
  if (postingPath || postingQuery) return `url:${canonical}`;
  const context = [job.company, job.title, job.location].map(value => value.trim().toLowerCase().replace(/\s+/g, ' '));
  return `form:${canonical}:${JSON.stringify(context)}`;
}

export function applicationKeys(job: Pick<JobListing, 'id' | 'platform' | 'url' | 'applicationUrl' | 'company' | 'title' | 'location'>): string[] {
  const keys = [`listing:${job.platform ?? 'seek'}:${job.id}`];
  const form = applicationFormKey(job, job.applicationUrl ?? job.url);
  if (form) keys.push(form);
  if (job.platform === 'adzuna' || job.platform === 'jora') {
    const listing = applicationFormKey(job, job.url);
    if (listing && !keys.includes(listing)) keys.push(listing);
    // Referral parameters differ from the account's native board history.
    // The board's actual posting ID identifies the same vacancy reliably.
    for (const raw of [job.url, job.applicationUrl]) {
      if (!raw) continue;
      try {
        const url = new URL(raw), board = jobBoardForUrl(raw);
        const id = board === 'seek' ? url.pathname.match(/^\/job\/(\d+)(?:\/|$)/)?.[1]
          : board === 'indeed' ? url.searchParams.get('jk') ?? url.searchParams.get('vjk') : null;
        if (id && (board !== 'indeed' || /^[a-f0-9]{16}$/i.test(id))) keys.push(`listing:${board}:${id}`);
      } catch { /* An unreadable destination provides no duplicate evidence. */ }
    }
  }
  return keys;
}

/** A matching role on a different platform/form is explicitly allowed. */
export function sameApplication(record: AppliedRecord, job: JobListing): boolean {
  if (record.platform === (job.platform ?? 'seek') && record.jobId === job.id) return true;
  const known = applicationKeys(job);
  if (known.includes(`listing:${record.platform}:${record.jobId}`)) return true;
  // A native search can encounter an application previously found through an
  // aggregator. Compare original posting IDs in both directions, including
  // SEEK's au.seek.com referral host and its usual seek.com.au host.
  if (record.platform === 'jora' || record.platform === 'adzuna') {
    const priorKeys = applicationKeys({ ...record, id: record.jobId });
    if (priorKeys.some(key => key.startsWith('listing:') && known.includes(key))) return true;
  }
  return [record.url, record.applicationUrl].some(raw => {
    const form = raw ? applicationFormKey(record, raw) : null;
    return form !== null && known.includes(form);
  });
}
