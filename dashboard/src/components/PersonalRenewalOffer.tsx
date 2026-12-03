import { useState } from 'react';
import { BILLING_CHANGED } from '../billing';
import { aud } from '../pricing';
import { renewalLastDay, type PersonalRenewal } from '../renewal-offer';
import { useNow } from '../useNow';
import { RenewalOfferPreview } from './RenewalOfferPreview';

export function PersonalRenewalOffer({ name, renewal, checkoutEnabled }: {
  name: string; renewal: PersonalRenewal; checkoutEnabled: boolean;
}) {
  const [open, setOpen] = useState(() => new URLSearchParams(window.location.search).get('payment') !== 'success');
  const [declined, setDeclined] = useState(false);
  const now = useNow(1_000);
  if (declined) return null;
  if (renewal.status !== 'available') return (
    <section className="renewal-dashboard-summary" aria-label="Renewal progress">
      <strong>{renewal.confirmedCount} of {renewal.offer.minimumSubmissions} confirmed applications</strong>
      {renewal.status === 'extended' && <span>Pass extended at no extra cost</span>}
    </section>
  );
  if (renewal.offer.redeemBefore && now >= Date.parse(renewal.offer.redeemBefore)) return null;
  const lastDay = renewalLastDay(renewal.offer);
  return (
    <>
      <div className="renewal-dashboard-summary">
        <div>
          <strong>Your Get Owtomated renewal offer · {aud(renewal.offer.priceCents)}</strong>
          {lastDay && <div className="job-meta">Valid until {lastDay} · Sydney time</div>}
        </div>
        <button type="button" className="btn btn-small" onClick={() => setOpen(true)}>View offer</button>
      </div>
      {open && <RenewalOfferPreview name={name} offer={renewal.offer} onClose={() => setOpen(false)}
        customer={{ checkoutEnabled, onDeclined: () => {
          setDeclined(true);
          window.dispatchEvent(new Event(BILLING_CHANGED));
        } }} />}
    </>
  );
}
