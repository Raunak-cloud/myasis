import { applicationVerificationBlock, plainReason } from '../src/run-messages.js';
import type { PreparedApplication } from '../../seek-bot/src/application-review-types.js';
import type { SigninSession } from './signin-sessions.js';
import { EMPLOYER_SOURCES } from '../../seek-bot/src/employer-source-config.js';

const RUN_PREFERENCES = [
  'KEYWORDS', 'EXCLUDED_COMPANIES', 'PLATFORMS', 'WORK_ARRANGEMENTS', 'JOB_TYPES', 'ONSITE_CITY',
  'SEARCH_RADIUS_KM', 'MIN_SALARY', 'MIN_HOURLY_RATE', 'MIN_SCORE', 'MAX_AGE_DAYS',
  'MAX_APPS_PER_DAY', 'DAILY_APPLICATION_CAP_CHOSEN', 'MAX_EVALUATIONS', 'COVER_LETTER_MODE', 'COVER_LETTER_TEXT_B64',
  'COVER_LETTER_INSTRUCTIONS', 'AI_INSTRUCTIONS_B64', 'JORA_BETA_ENABLED', 'EMPLOYER_APPLICATIONS_ENABLED',
];
const OPERATOR_RUN_PREFERENCES = ['APPLICATION_AI_MODEL', 'APPLICATION_AGENT_MODE', 'APPLICATION_AGENT_SCREENSHOTS_EVERY_TURN',
  ...EMPLOYER_SOURCES.map(source => source.key)];
export function visibleRunSettings(settings: Record<string, string>, operator: boolean): Record<string, string> {
  const keys = operator ? [...RUN_PREFERENCES, ...OPERATOR_RUN_PREFERENCES] : RUN_PREFERENCES;
  return Object.fromEntries(keys.filter(key => Object.hasOwn(settings, key)).map(key => [key, settings[key]]));
}

export function listingLink(raw: string): string {
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return '';
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:access[_-]?token|refresh[_-]?token|seek[_-]?token|token|session[_-]?(?:id|token)|auth[_-]?code|password)$/i.test(key)) {
        url.searchParams.delete(key);
      }
    }
    if (/(?:[#?&])(?:(?:access|refresh|seek)[_-]?)?(?:token|session[_-]?(?:id|token)|password)=/i.test(url.hash)) url.hash = '';
    return url.href;
  } catch { return ''; }
}

export function customerPreparedApplication(draft: PreparedApplication) {
  const { id, platform, title, company, location, url } = draft.job;
  const { preparation, email } = draft;
  return {
    revision: draft.revision,
    job: { id, platform, title, company, location, url: listingLink(url) },
    resume: draft.resume,
    coverLetter: draft.coverLetter,
    answers: Array.isArray(draft.answers) ? draft.answers.map(({ question, answer }) => ({ question, answer })) : [],
    complimentary: Boolean(draft.bonusRunId),
    preparation: preparation && { stage: preparation.stage, version: preparation.version, access: preparation.access },
    email: email && { to: email.to, subject: email.subject, attachCoverLetter: email.attachCoverLetter },
  };
}

export function customerPreparedReview<T extends {
  id: string; status: string; detail: string | null; application: PreparedApplication; operator_hold?: unknown; security_retry?: unknown;
}>(row: T) {
  return {
    id: row.id, status: row.status,
    detail: row.detail && !applicationVerificationBlock.test(row.detail) ? plainReason(row.detail) : null,
    application: customerPreparedApplication(row.application),
    operator_hold: row.operator_hold ? { reason: 'This application needs a review before it can be sent.' } : null,
    security_retry: row.security_retry,
  };
}

export function customerSigninSession(session: SigninSession | null | undefined) {
  if (!session) return null;
  const { id, startedAt, expiresAt, target, state, revision, password, message, assist } = session;
  return { id, startedAt, expiresAt, target, state, revision, password, message: plainReason(message),
    assist: assist && { state: assist.state, message: plainReason(assist.message) } };
}

export function customerEmailHistory<T extends {
  reason?: string | null; contactReviewReason?: string | null; deliveryReason?: string | null;
  sourceRunId?: string | null; sourceUrl?: string | null;
}>(item: T) {
  const { reason, contactReviewReason, deliveryReason, sourceRunId, sourceUrl, ...view } = item;
  return { ...view, reason: reason ? plainReason(reason) : null,
    sourceUrl: sourceUrl ? listingLink(sourceUrl) : null,
    contactReviewReason: contactReviewReason ? plainReason(contactReviewReason) : null,
    deliveryReason: deliveryReason ? plainReason(deliveryReason) : null };
}

const ACTION_LABEL: Record<string, string> = {
  'account-created': 'Created an employer account.',
  'signed-in': 'Signed in to your employer account.',
  'password-reset': 'Reset your employer account password.',
  'authentication-prepared': 'Prepared employer sign-in.',
  'resume-uploaded': 'Uploaded your resume.',
  'email-code': 'Completed email verification.',
};

export function customerApplicationActions(actions: unknown[]) {
  return actions.flatMap(action => {
    if (!action || typeof action !== 'object') return [];
    const { kind, at, site, email } = action as { kind?: string; at?: string; site?: string; email?: string };
    if (!kind || !Object.hasOwn(ACTION_LABEL, kind)) return [];
    return [{ kind, at, site, email, detail: ACTION_LABEL[kind] }];
  });
}
