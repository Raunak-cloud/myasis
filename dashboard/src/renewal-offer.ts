import { PAID_PLANS } from './pricing.js';

const DAY_MS = 86_400_000;
export const RENEWAL_PLAN = PAID_PLANS['intensive-pass'];

export interface RenewalOffer {
  priceCents: number;
  minimumSubmissions: number;
  durationDays: number;
  redeemBefore?: string;
}

const offerDate = new Intl.DateTimeFormat('en-AU', { day: 'numeric', month: 'long', timeZone: 'Australia/Sydney' });
export function renewalLastDay(offer: RenewalOffer): string | undefined {
  if (offer.redeemBefore) return offerDate.format(Date.parse(offer.redeemBefore) - 1);
}

export type PersonalRenewal = { accountId: string; offer: RenewalOffer } & (
  { status: 'available' } |
  { status: 'active' | 'extended'; confirmedCount: number; startsAt: string; expiresAt: string | null }
);

export interface RenewalApplication {
  vacancyKey: string;
  submittedAt: number;
  confirmedAt: number | null;
  outcome: 'confirmed' | 'unconfirmed' | 'failed' | 'prepared' | 'already-applied';
}

export function renewalAccess(
  offer: RenewalOffer,
  startsAt: number,
  asOf: number,
  applications: readonly RenewalApplication[],
) {
  const minimumEnd = startsAt + offer.durationDays * DAY_MS;
  if (asOf < startsAt) {
    return { status: 'not-started', confirmedCount: 0, expiresAt: null } as const;
  }

  // The source must supply a canonical key shared by listings for the same vacancy.
  const confirmed = new Map<string, number>();
  for (const application of applications) {
    const { vacancyKey, submittedAt, confirmedAt, outcome } = application;
    const key = vacancyKey.trim();
    if (outcome !== 'confirmed' || !key || confirmedAt === null ||
      !Number.isFinite(submittedAt) || !Number.isFinite(confirmedAt) ||
      submittedAt < startsAt || confirmedAt < submittedAt || confirmedAt > asOf) continue;
    confirmed.set(key, Math.min(confirmed.get(key) ?? confirmedAt, confirmedAt));
  }

  const confirmations = [...confirmed.values()].sort((a, b) => a - b);
  const milestoneAt = confirmations[offer.minimumSubmissions - 1];
  const expiresAt = milestoneAt === undefined ? null : Math.max(minimumEnd, milestoneAt);
  const confirmedCount = expiresAt === null
    ? confirmations.length
    : confirmations.filter(time => time <= expiresAt).length;
  const status = expiresAt !== null && asOf >= expiresAt
    ? 'ended'
    : asOf >= minimumEnd ? 'extended' : 'active';
  return { status, confirmedCount, expiresAt } as const;
}
