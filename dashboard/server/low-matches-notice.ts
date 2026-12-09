import type { LowMatchesNotice } from '../src/low-matches-notice.js';
import { one } from './db/index.js';
import { upsertSettingRow } from './db/records.js';

const recipientId = '183';
export const LOW_MATCHES_NOTICE_DISMISSED = 'LOW_MATCHES_NOTICE_1557_DISMISSED';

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

export async function dismissLowMatchesNotice(userId: string): Promise<boolean> {
  if (userId !== recipientId) return false;
  await upsertSettingRow(userId, LOW_MATCHES_NOTICE_DISMISSED, '1');
  return true;
}
