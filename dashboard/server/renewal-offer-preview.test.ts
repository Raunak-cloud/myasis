import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RENEWAL_PLAN, renewalAccess, renewalLastDay, type RenewalApplication } from '../src/renewal-offer.js';
import { renewalOfferPreviewFor } from './renewal-offer-preview.js';

const offer = renewalOfferPreviewFor('183')!;
const day = 86_400_000;
const start = Date.UTC(2026, 10, 25, 14);
const minimumEnd = start + 30 * day;

function applications(count: number, confirmedAt: number): RenewalApplication[] {
  return Array.from({ length: count }, (_, index) => ({
    vacancyKey: `vacancy-${index}`,
    submittedAt: confirmedAt - 1000,
    confirmedAt,
    outcome: 'confirmed',
  }));
}

test('sets the price, 30 days and 300 confirmed submissions for the intended account only', () => {
  assert.deepEqual(offer, { priceCents: 8399, minimumSubmissions: 300, durationDays: 30, redeemBefore: '2026-12-08T13:00:00.000Z' });
  assert.equal(renewalLastDay(offer), '8 December');
  assert.equal(RENEWAL_PLAN.priceCents - offer.priceCents, 1551);
  assert.equal(renewalOfferPreviewFor('1'), undefined);
  assert.equal(renewalOfferPreviewFor('184'), undefined);
});

test('starts access at activation and keeps it active through the 30-day minimum', () => {
  const jobs = applications(300, start + 10 * day);
  assert.equal(renewalAccess(offer, start, start - 1, jobs).status, 'not-started');
  assert.equal(renewalAccess(offer, start, start, jobs).status, 'active');
  assert.deepEqual(renewalAccess(offer, start, minimumEnd - 1, jobs), {
    status: 'active', confirmedCount: 300, expiresAt: minimumEnd,
  });
  assert.deepEqual(renewalAccess(offer, start, minimumEnd, jobs), {
    status: 'ended', confirmedCount: 300, expiresAt: minimumEnd,
  });
});

test('continues indefinitely below the target and ends exactly when the 300th application is confirmed', () => {
  const jobs = applications(299, start + 15 * day);
  const milestone = minimumEnd + 120 * day;
  const final = { ...jobs[0], vacancyKey: 'final', submittedAt: minimumEnd - 1, confirmedAt: milestone };
  const later = { ...final, vacancyKey: 'later', submittedAt: milestone + 1, confirmedAt: milestone + 2 };
  assert.deepEqual(renewalAccess(offer, start, minimumEnd, []), {
    status: 'extended', confirmedCount: 0, expiresAt: null,
  });
  assert.deepEqual(renewalAccess(offer, start, milestone - 1, [...jobs, final]), {
    status: 'extended', confirmedCount: 299, expiresAt: null,
  });
  for (const asOf of [milestone, milestone + day]) {
    assert.deepEqual(renewalAccess(offer, start, asOf, [later, final, ...jobs.reverse()]), {
      status: 'ended', confirmedCount: 300, expiresAt: milestone,
    });
  }
});

test('ignores failed, prepared, already-applied, unconfirmed and pre-pass applications', () => {
  const jobs = applications(299, minimumEnd);
  const valid = { ...jobs[0], vacancyKey: 'final' };
  const ignored: RenewalApplication[] = [
    { ...valid, vacancyKey: ' ', confirmedAt: minimumEnd },
    { ...valid, submittedAt: start - 1 },
    { ...valid, confirmedAt: null },
    { ...valid, confirmedAt: Number.NaN },
    { ...valid, confirmedAt: valid.submittedAt - 1 },
    { ...valid, submittedAt: Number.NaN },
    ...(['unconfirmed', 'failed', 'prepared', 'already-applied'] as const).map(outcome => ({ ...valid, outcome })),
    { ...jobs[0], confirmedAt: minimumEnd - 1 }, // Same vacancy via another source.
  ];
  assert.deepEqual(renewalAccess(offer, start, minimumEnd, [...jobs, ...ignored]), {
    status: 'extended', confirmedCount: 299, expiresAt: null,
  });
  assert.deepEqual(renewalAccess(offer, start, minimumEnd, [...ignored, valid, ...jobs]), {
    status: 'ended', confirmedCount: 300, expiresAt: minimumEnd,
  });
});
