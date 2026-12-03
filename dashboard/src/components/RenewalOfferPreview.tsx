import { useEffect, useRef, useState } from 'react';
import { aud } from '../pricing';
import { RENEWAL_PLAN, renewalAccess, renewalLastDay, type RenewalOffer } from '../renewal-offer';
import { MascotLogo } from './MascotLogo';
import './RenewalOfferPreview.css';

function RenewalRulesPreview({ offer }: { offer: RenewalOffer }) {
  const [scenarioIndex, setScenarioIndex] = useState(0);
  const minimum = offer.minimumSubmissions;
  const duration = offer.durationDays;
  const scenarios = [
    { day: duration - 1, count: minimum, message: `The pass stays active through day ${duration}.` },
    { day: duration, count: minimum - 1, message: 'The pass extends at no extra cost.' },
    { day: duration, count: minimum, message: 'The minimum period and application target are both complete.' },
    { day: duration + 1, count: minimum, message: 'The extension ends as soon as the final application is confirmed.' },
  ];
  const scenario = scenarios[scenarioIndex];
  const now = scenario.day * 86_400_000;
  const result = renewalAccess(offer, 0, now, Array.from({ length: scenario.count }, (_, index) => {
    const confirmedAt = index === scenario.count - 1 ? now : now - 86_400_000;
    return { vacancyKey: `example-${index}`, submittedAt: confirmedAt - 60_000, confirmedAt, outcome: 'confirmed' };
  }));
  const status = result.status === 'ended' ? 'Pass ended' : result.status === 'extended' ? 'Pass extended' : 'Pass active';

  return (
    <details className="renewal-rules-preview">
      <summary>Test offer rules</summary>
      <label>
        Example scenario
        <select value={scenarioIndex} onChange={event => setScenarioIndex(Number(event.target.value))}>
          {scenarios.map(({ day, count }, index) => (
            <option value={index} key={index}>Day {day} · {count} confirmations</option>
          ))}
        </select>
      </label>
      <p role="status"><strong>{status}</strong> · {scenario.message}</p>
    </details>
  );
}

export function RenewalOfferPreview({ name, offer, onClose, customer }: {
  name: string; offer: RenewalOffer; onClose: () => void; customer?: { checkoutEnabled: boolean; onDeclined: () => void };
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const firstName = name.trim().split(/\s+/)[0];
  const savings = RENEWAL_PLAN.priceCents - offer.priceCents;
  const lastDay = renewalLastDay(offer);
  const [confirmDecline, setConfirmDecline] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const keepOffer = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => {
    if (confirmDecline) keepOffer.current?.focus();
  }, [confirmDecline]);

  async function respond(decline: boolean) {
    if (!customer || busy) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(decline ? '/api/billing/renewal/decline' : '/api/billing/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(decline ? { confirm: true } : {
          planKey: RENEWAL_PLAN.key, personalRenewal: true, amountCents: offer.priceCents,
        }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Please try again.');
      if (decline) customer.onDeclined();
      else window.location.assign(result.url);
    } catch (reason) {
      setError((reason as Error).message);
      setBusy(false);
    }
  }

  return (
    <dialog ref={dialog} className="renewal-preview" aria-labelledby={confirmDecline ? 'decline-renewal-title' : 'renewal-preview-title'}
      onClose={onClose} onCancel={event => {
        if (busy || confirmDecline) event.preventDefault();
        if (confirmDecline && !busy) { setConfirmDecline(false); setError(''); }
      }} onClick={event => event.stopPropagation()}>
      <header className="renewal-preview-header">
        <span>{customer ? 'Personal renewal offer' : `Admin preview${name ? ` · ${name}` : ''}`}</span>
        <form method="dialog"><button className="btn btn-small" type="submit" disabled={busy} autoFocus>{customer ? 'Close' : 'Close preview'}</button></form>
      </header>
      {confirmDecline ? <section className="renewal-decline-confirmation">
        <h2 id="decline-renewal-title">Permanently decline this offer?</h2>
        <p>The {aud(offer.priceCents)} price and the no-cost extension will no longer be available to you.</p>
        {error && <p className="banner banner-bad" role="alert">{error}</p>}
        <div className="renewal-decline-actions">
          <button ref={keepOffer} className="btn" type="button" disabled={busy} onClick={() => { setConfirmDecline(false); setError(''); }}>Keep offer</button>
          <button className="btn btn-danger-solid" type="button" disabled={busy} onClick={() => void respond(true)}>{busy ? 'Declining…' : 'Decline permanently'}</button>
        </div>
      </section> : <article className="renewal-offer">
        <div className="renewal-offer-hero">
          <div className="renewal-offer-art" aria-hidden="true">
            <MascotLogo size={78} />
          </div>
          <p className="renewal-offer-kicker">{firstName ? `Your renewal offer, ${firstName}` : 'Your renewal offer'}</p>
          <h2 id="renewal-preview-title">{RENEWAL_PLAN.name}</h2>
          <div className="renewal-offer-price">
            <strong>{aud(offer.priceCents)}</strong>
            {savings > 0 && <span>Save {aud(savings)}</span>}
          </div>
          <p className="renewal-offer-payment">One payment · {offer.durationDays} days of access</p>
          {lastDay && <p className="renewal-offer-deadline">Valid until {lastDay} · Sydney time</p>}
        </div>
        <div className="renewal-offer-body">
          <div className="renewal-offer-terms">
            <h3><strong>{offer.minimumSubmissions}</strong> confirmed applications</h3>
            <p>If you haven’t reached {offer.minimumSubmissions} new confirmed applications after {offer.durationDays} days, your pass stays active at no extra cost until you do.</p>
          </div>
          {error && <p className="banner banner-bad" role="alert">{error}</p>}
          <button className="btn primary renewal-offer-cta" type="button" disabled={!customer?.checkoutEnabled || busy} onClick={() => void respond(false)}>
            {busy ? 'Opening checkout…' : `Renew for ${aud(offer.priceCents)}`}
          </button>
          <p className="renewal-offer-note">No automatic renewal</p>
          {customer && <button className="btn renewal-decline" type="button" disabled={busy} onClick={() => { setConfirmDecline(true); setError(''); }}>Decline offer</button>}
        </div>
      </article>}
      {!customer && <RenewalRulesPreview offer={offer} />}
    </dialog>
  );
}
