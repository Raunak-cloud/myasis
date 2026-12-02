import { getPool, query } from './index.js';
import { renewalApplicationWrite } from '../personal-renewal.js';
import { accountAccess } from '../../../seek-bot/src/employer-account.js';
import type { CandidateProfile } from '../candidate-profile.js';

/**
 * One place for the insert/upsert SQL shared between `migrate-files.ts` (the
 * one-time import from the old shared local files) and `run-sync.ts` (the
 * ongoing, repeatable per-run export/import). Keeping the query shapes here
 * means both call sites can only drift in whether they call a function, not
 * in what the SQL actually does.
 *
 * Every insert here is written to be safely repeatable: ON CONFLICT DO
 * NOTHING against a natural-key unique index (see schema.sql), so re-running
 * a migration or re-syncing the same run twice can never duplicate a row.
 */

export async function upsertProfileRow(uid: string, p: CandidateProfile): Promise<void> {
  await query(
    `INSERT INTO profiles (
       user_id, full_name, email, phone, suburb, state, postcode, work_rights,
       has_driver_licence, willing_to_relocate, willing_to_travel, headline,
       experience_summary, skills, highest_qualification, expected_salary,
       notice_period, linkedin, portfolio, pronouns, gender, disability, referral_source
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
     ON CONFLICT (user_id) DO UPDATE SET
       full_name = EXCLUDED.full_name, email = EXCLUDED.email, phone = EXCLUDED.phone,
       suburb = EXCLUDED.suburb, state = EXCLUDED.state, postcode = EXCLUDED.postcode,
       work_rights = EXCLUDED.work_rights, has_driver_licence = EXCLUDED.has_driver_licence,
       willing_to_relocate = EXCLUDED.willing_to_relocate, willing_to_travel = EXCLUDED.willing_to_travel,
       headline = EXCLUDED.headline, experience_summary = EXCLUDED.experience_summary,
       skills = EXCLUDED.skills, highest_qualification = EXCLUDED.highest_qualification,
       expected_salary = EXCLUDED.expected_salary, notice_period = EXCLUDED.notice_period,
       linkedin = EXCLUDED.linkedin, portfolio = EXCLUDED.portfolio,
       pronouns = EXCLUDED.pronouns, gender = EXCLUDED.gender,
       disability = EXCLUDED.disability, referral_source = EXCLUDED.referral_source,
       updated_at = now()`,
    [
      uid, p.fullName, p.email, p.phone, p.suburb, p.state, p.postcode, p.workRights,
      p.hasDriverLicence, p.willingToRelocate, p.willingToTravel, p.headline,
      p.experienceSummary, p.skills, p.highestQualification, p.expectedSalary,
      p.noticePeriod, p.linkedin, p.portfolio, p.pronouns, p.gender, p.disability,
      p.referralSource,
    ],
  );
}

export async function upsertSettingRow(uid: string, key: string, value: string): Promise<void> {
  await query(
    `INSERT INTO settings (user_id, key, value) VALUES ($1,$2,$3)
     ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value`,
    [uid, key, value],
  );
}

interface ResumeRow {
  label: string;
  fileName: string;
  seekName?: string | null;
  size?: number;
  isDefault?: boolean;
  uploadedAt?: string | Date;
}

/** Matched by `resumes_user_file_idx (user_id, file_name)` — see schema.sql. */
export async function insertResumeRow(uid: string, r: ResumeRow): Promise<void> {
  await query(
    `INSERT INTO resumes (user_id, label, file_name, seek_name, size_bytes, is_default, uploaded_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (user_id, file_name) DO NOTHING`,
    [uid, r.label, r.fileName, r.seekName ?? null, r.size ?? 0, !!r.isDefault, r.uploadedAt ?? new Date()],
  );
}

interface KnowledgeRow {
  label: string;
  kind: 'file' | 'note';
  fileName?: string | null;
  body?: string | null;
  size?: number;
  enabled?: boolean;
  addedAt?: string | Date;
}

/**
 * File-kind and note-kind items are deduped on different natural keys (see
 * `knowledge_items_user_file_idx` / `..._user_note_idx` in schema.sql), so
 * each kind needs its own ON CONFLICT target — Postgres only allows one
 * arbiter per statement.
 */
export async function insertKnowledgeItemRow(uid: string, k: KnowledgeRow): Promise<void> {
  const conflict = k.kind === 'file' ? '(user_id, file_name) WHERE kind = \'file\'' : '(user_id, label) WHERE kind = \'note\'';
  await query(
    `INSERT INTO knowledge_items (user_id, label, kind, file_name, body, size_bytes, enabled, added_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT ${conflict} DO NOTHING`,
    [uid, k.label, k.kind, k.fileName ?? null, k.body ?? null, k.size ?? 0, k.enabled !== false, k.addedAt ?? new Date()],
  );
}

interface ApplicationRow {
  confirmationStatus?: 'unconfirmed' | null;
  jobId: string;
  title: string;
  company: string;
  location?: string;
  url?: string;
  applicationUrl?: string | null;
  platform?: string;
  score?: number;
  salary?: string | null;
  workArrangement?: string | null;
  ageDaysAtApply?: number | null;
  coverLetter?: string | null;
  answers?: unknown[];
  scoreReasons?: unknown[];
  outcome?: string | null;
  appliedAt?: string | Date;
  /** Submitted on an employer's own site — counted against the daily employer-site allowance. */
  external?: boolean;
  /** That employer site's host. */
  site?: string | null;
  /** What Myasis did on the candidate's behalf while applying. */
  actions?: unknown[];
  /** False for observed or unconfirmed history retained for duplicate protection. */
  submittedByMyasis?: boolean;
  /** The resume file sent with it. */
  resumeName?: string | null;
}

/** Board ids belong to their platform; the same id on another board is allowed. */
export async function insertApplicationRow(uid: string, a: ApplicationRow, sourceRunId?: string): Promise<boolean> {
  // Attribution comes from the server's run capability, never an applied.json field.
  if (sourceRunId !== undefined && !/^[1-9]\d*$/.test(sourceRunId)) throw new Error('Invalid application source run.');
  return renewalApplicationWrite(getPool(), uid, async db => {
    const result = await db.query<{ id: string }>(
      `INSERT INTO applications (
         user_id, job_id, title, company, location, url, platform, score, salary,
         work_arrangement, age_days_at_apply, cover_letter, answers, score_reasons,
         outcome, applied_at, external, submitted_by_myasis, site, actions, resume_name, application_url, confirmation_status${sourceRunId ? ', source_run_id' : ''}
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23${sourceRunId ? ', (SELECT id FROM run_starts WHERE id=$24 AND user_id=$1)' : ''})
       ON CONFLICT (user_id, platform, job_id) DO NOTHING
       RETURNING id`,
      [
        uid, a.jobId, a.title, a.company, a.location ?? '', a.url ?? '',
        a.platform ?? 'seek', a.score ?? 0, a.salary ?? null, a.workArrangement ?? null,
        a.ageDaysAtApply ?? null, a.coverLetter ?? null,
        JSON.stringify(a.answers ?? []), JSON.stringify(a.scoreReasons ?? []),
        a.outcome ?? null, a.appliedAt ?? new Date(), a.external === true,
        a.confirmationStatus === 'unconfirmed' ? false : a.submittedByMyasis ?? ((a.score ?? 0) > 0 || Boolean(a.coverLetter)),
        a.site ?? null, JSON.stringify(a.actions ?? []), a.resumeName ?? null,
        a.applicationUrl ?? null,
        a.confirmationStatus ?? null,
        ...(sourceRunId ? [sourceRunId] : []),
      ],
    );
    return result.rows.length > 0;
  });
}

/** Operator correction, never a retry. Keep the original application and trace
 * for duplicate protection; append an audit event atomically and idempotently. */
export async function markApplicationUnconfirmed(uid: string, platform: string, jobId: string, reason: string): Promise<boolean> {
  if (!reason.trim()) throw new Error('A confirmation correction requires a reason.');
  return renewalApplicationWrite(getPool(), uid, async db => {
    const result = await db.query<{ id: string }>(`WITH corrected AS (
      UPDATE applications SET confirmation_status = 'unconfirmed', submitted_by_myasis = false
      WHERE user_id = $1 AND platform = $2 AND job_id = $3 AND confirmation_status IS DISTINCT FROM 'unconfirmed'
      RETURNING user_id, job_id, title, company, url
    ) INSERT INTO run_events(user_id, job_id, status, title, company, reason, url)
      SELECT user_id, job_id, 'unconfirmed', title, company, $4, url FROM corrected RETURNING id`,
    [uid, platform, jobId, reason]);
    return result.rows.length > 0;
  });
}

interface SiteAccountUse {
  site: string;
  email: string;
  createdByMyasis: boolean;
  jobTitle?: string | null;
  company?: string | null;
  at?: string | Date;
}

/**
 * Remembers an employer-site account Myasis created or used.
 *
 * Kept apart from applications because an account outlives the attempt that
 * needed it: one created on a form that later stopped still exists, and its
 * owner has to be able to find it.
 */
export async function upsertSiteAccount(uid: string, use: SiteAccountUse): Promise<void> {
  if (!use.site || !use.email) return;
  await query(
    `INSERT INTO site_accounts (user_id, site, email, created_by_myasis, job_title, company, first_used_at, last_used_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$7)
     ON CONFLICT (user_id, site, email) DO UPDATE SET
       created_by_myasis = site_accounts.created_by_myasis OR EXCLUDED.created_by_myasis,
       last_used_at = GREATEST(site_accounts.last_used_at, EXCLUDED.last_used_at)`,
    [uid, use.site, use.email.toLowerCase(), use.createdByMyasis, use.jobTitle ?? null, use.company ?? null, use.at ?? new Date()],
  );
}

interface RunEventRow {
  jobId?: string | null;
  status: string;
  title?: string | null;
  company?: string | null;
  reason?: string | null;
  url?: string | null;
  ts?: string | Date;
  /** Employer questions the run could not answer, for the answer bank — see attention.ts for the shape. */
  questions?: unknown[] | null;
  accountAccess?: unknown;
  reviewCache?: {
    disposition: string;
    listingFingerprint?: string | null;
    contextFingerprint?: string | null;
    expiresAt: string | Date | null;
    contentFingerprint?: string | null;
  } | null;
}

/** Matched by `run_events_dedupe_idx (user_id, job_id, status, ts)`. */
export async function insertRunEventRow(uid: string, e: RunEventRow): Promise<void> {
  await query(
    `WITH owner_job_lock AS (
       SELECT pg_advisory_xact_lock(hashtextextended($15,0))
     ) INSERT INTO run_events (
       user_id, job_id, status, title, company, reason, url, ts, questions,
       review_disposition, review_listing_fingerprint, review_context_fingerprint, review_expires_at, review_content_fingerprint, account_access
     ) SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$16 FROM owner_job_lock
     ON CONFLICT (user_id, job_id, status, ts) DO UPDATE SET
       questions = COALESCE(EXCLUDED.questions, run_events.questions),
       account_access = COALESCE(EXCLUDED.account_access, run_events.account_access),
       review_disposition = COALESCE(EXCLUDED.review_disposition, run_events.review_disposition),
       review_listing_fingerprint = COALESCE(EXCLUDED.review_listing_fingerprint, run_events.review_listing_fingerprint),
       review_context_fingerprint = COALESCE(EXCLUDED.review_context_fingerprint, run_events.review_context_fingerprint),
       review_expires_at = CASE WHEN EXCLUDED.review_disposition IS NOT NULL THEN EXCLUDED.review_expires_at ELSE run_events.review_expires_at END,
       review_content_fingerprint = COALESCE(EXCLUDED.review_content_fingerprint, run_events.review_content_fingerprint)`,
    [
      uid, e.jobId ?? null, e.status ?? 'unknown', e.title ?? null, e.company ?? null, e.reason ?? null, e.url ?? null, e.ts ?? new Date(),
      e.questions?.length ? JSON.stringify(e.questions) : null,
      e.reviewCache?.disposition ?? null,
      e.reviewCache?.listingFingerprint ?? null,
      e.reviewCache?.contextFingerprint ?? null,
      e.reviewCache?.expiresAt ?? null,
      e.reviewCache?.contentFingerprint ?? null,
      `candidate-answers:${uid}:${e.jobId??''}`,
      e.status==='needs-human'&&accountAccess(e.accountAccess)?JSON.stringify(accountAccess(e.accountAccess)):null,
    ],
  );
}
