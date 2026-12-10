import type { LowMatchesNotice, LowMatchesNoticeStatus } from '../src/low-matches-notice.js';
import { one, query } from './db/index.js';

const recipientId = '183';
const LOW_MATCHES_NOTICE_DISMISSED = 'LOW_MATCHES_NOTICE_1557_DISMISSED';
const LOW_MATCHES_NOTICE_SHOWN = 'LOW_MATCHES_NOTICE_1557_SHOWN';
export const LOW_MATCHES_NOTICE_KEYS: readonly string[] = [LOW_MATCHES_NOTICE_SHOWN, LOW_MATCHES_NOTICE_DISMISSED];

/** Approved snapshot of the completed 10 December run, limited to its owner. */
const notice: LowMatchesNotice = {
  runLabel: '10 December · 7:22 am',
  reviewed: 17,
  matches: 0,
  submitted: 0,
  preferencesSummary: 'your latest run looked for senior data, BI and reporting roles that are fully remote in Australia or hybrid in Sydney.',
};

export async function lowMatchesNoticeFor(userId: string): Promise<LowMatchesNotice | undefined> {
  if (userId !== recipientId) return undefined;
  const dismissed = await one('SELECT 1 FROM settings WHERE user_id = $1 AND key = $2', [userId, LOW_MATCHES_NOTICE_DISMISSED]);
  return dismissed ? undefined : notice;
}

export async function recordLowMatchesNoticeEvent(userId: string, event: 'shown' | 'dismiss'): Promise<boolean> {
  if (userId !== recipientId) return false;
  const key = event === 'shown' ? LOW_MATCHES_NOTICE_SHOWN : LOW_MATCHES_NOTICE_DISMISSED;
  await query(
    `INSERT INTO settings (user_id, key, value) VALUES ($1, $2, $3)
     ON CONFLICT (user_id, key) DO NOTHING`,
    [userId, key, new Date().toISOString()],
  );
  return true;
}

export async function lowMatchesNoticeStatusFor(userId: string): Promise<LowMatchesNoticeStatus | undefined> {
  if (userId !== recipientId) return undefined;
  const rows = await query<{ key: string; value: string }>(
    'SELECT key, value FROM settings WHERE user_id = $1 AND key = ANY($2::text[])',
    [userId, LOW_MATCHES_NOTICE_KEYS],
  );
  const values = new Map(rows.map(({ key, value }) => [key, value]));
  const dismissal = values.get(LOW_MATCHES_NOTICE_DISMISSED);
  return {
    shownAt: values.get(LOW_MATCHES_NOTICE_SHOWN) ?? null,
    dismissed: dismissal !== undefined,
    // The original dismissal stored a flag without a time.
    dismissedAt: dismissal === '1' ? null : dismissal ?? null,
  };
}
