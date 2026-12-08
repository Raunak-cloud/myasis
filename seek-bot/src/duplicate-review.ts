import { sameApplication, applicationKeys, companyTitleKey } from './application-identity.js';
import { config } from './config.js';
import { strictApplicationRules } from './strict-application-rules.js';
import { AppliedIndex } from './store.js';
import type { AppliedRecord, JobListing } from './types.js';

export interface DuplicateReview {
  decision: 'clear' | 'duplicate';
  reason: string;
  keys: string[];
  evidence?: { source: 'board' | 'history'; jobId: string; platform: string; url: string; appliedAt?: string };
}

/** The durable vacancy identifiers remain distinct from a submission rule:
 * two listings can be separate IDs while sharing an exact company and title. */
export function duplicateSubmissionKeys(job: JobListing): string[] {
  const pair = companyTitleKey(job);
  return [...applicationKeys(job), ...(pair ? ['company-title:' + pair] : [])];
}
export function reviewDuplicate(job: JobListing, history: readonly AppliedRecord[],
  sameBoard = Boolean(strictApplicationRules(config.aiInstructions))): DuplicateReview {
  const keys = duplicateSubmissionKeys(job);
  if (job.alreadyApplied) return {
    decision: 'duplicate', keys, reason: job.appliedNote || 'The job board confirms an earlier application to this role.',
    evidence: { source: 'board', jobId: job.id, platform: job.platform ?? 'seek', url: job.url },
  };
  const exact = history.find(record => sameApplication(record, job));
  const pair = companyTitleKey(job);
  const record = exact ?? (pair ? history.find(row => (sameBoard || row.platform !== (job.platform ?? 'seek'))
    && companyTitleKey(row) === pair) : undefined);
  return record ? {
    decision: 'duplicate', keys, reason: record.confirmationStatus === 'unconfirmed'
      ? 'A previous send to this listing or company and job title is unconfirmed. Automatic retry is held to avoid sending a duplicate.'
      : exact ? 'An application to this exact listing or application destination is already recorded.'
        : 'An application to this company and job title is already recorded.',
    evidence: { source: 'history', jobId: record.jobId, platform: record.platform, url: record.applicationUrl ?? record.url, appliedAt: record.appliedAt },
  } : { decision: 'clear', keys, reason: 'No recorded application matches this listing, destination or cross-board company and title.' };
}

/** Also used for direct/employer and approved Semi auto entry points. Refresh
 * locally at handoff; no model call, browser trip, or second agent decision.
 * A cached clearance supplied on a listing is never trusted. */
export function reviewCurrentDuplicate(job: JobListing): DuplicateReview {
  return reviewDuplicate(job, new AppliedIndex().all);
}

/** One run can apply on two boards. Listings already known to share a form
 * take turns through the same matching decision: the second sees the first
 * result, while an unsuccessful first attempt does not blacklist a vacancy. */
export class DuplicateReviewQueue {
  private readonly active = new Map<string, Promise<void>>();

  async enter(job: JobListing): Promise<() => void> {
    const keys = duplicateSubmissionKeys(job);
    for (;;) {
      const waiting = [...new Set(keys.flatMap(key => this.active.has(key) ? [this.active.get(key)!] : []))];
      if (waiting.length) { await Promise.all(waiting); continue; }
      let resolve!: () => void;
      const done = new Promise<void>(complete => { resolve = complete; });
      for (const key of keys) this.active.set(key, done);
      return () => {
        for (const key of keys) if (this.active.get(key) === done) this.active.delete(key);
        resolve();
      };
    }
  }
}
