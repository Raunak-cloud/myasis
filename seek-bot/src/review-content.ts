import { createHash } from 'node:crypto';
import type { JobListing } from './types.js';

/** Relative posting ages and source order are not changes to the advert. */
export function reviewContentFingerprint(job: JobListing): string | undefined {
  if (!job.description?.trim()) return undefined;
  const normalise = (value?: string) => (value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  return createHash('sha256').update(JSON.stringify({
    description: normalise(job.description),
    title: normalise(job.title),
    company: normalise(job.company),
    location: normalise(job.location),
    salary: normalise(job.salary),
    workArrangement: normalise(job.workArrangement),
    inferredMinSalary: job.inferredMinSalary,
  })).digest('hex');
}
