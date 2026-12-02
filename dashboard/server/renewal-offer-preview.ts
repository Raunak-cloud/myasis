import { RENEWAL_PLAN, type RenewalOffer } from '../src/renewal-offer.js';

const SUKANTH_RENEWAL_OFFER = { priceCents: 8399, minimumSubmissions: 300, durationDays: RENEWAL_PLAN.durationDays } satisfies RenewalOffer;

export function renewalOfferPreviewFor(accountId: string): RenewalOffer | undefined {
  if (accountId === '183') return SUKANTH_RENEWAL_OFFER;
}
