import { useEffect, useRef, useState } from 'react';
import { aud } from '../pricing';
import { RENEWAL_PLAN, renewalAccess, type RenewalOffer } from '../renewal-offer';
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

export function RenewalOfferPreview({ name, offer, onClose }: { name: string; offer: RenewalOffer; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const firstName = name.trim().split(/\s+/)[0];
  const savings = RENEWAL_PLAN.priceCents - offer.priceCents;

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  return (
    <dialog ref={dialog} className="renewal-preview" aria-labelledby="renewal-preview-title"
      onClose={onClose} onClick={event => event.stopPropagation()}>
      <header className="renewal-preview-header">
        <span>Admin preview{name ? ` · ${name}` : ''}</span>
        <form method="dialog"><button className="btn btn-small" type="submit" autoFocus>Close preview</button></form>
      </header>
      <article className="renewal-offer">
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
        </div>
        <div className="renewal-offer-body">
          <div className="renewal-offer-terms">
            <h3><strong>{offer.minimumSubmissions}</strong> confirmed applications</h3>
            <p>If you haven’t reached {offer.minimumSubmissions} new confirmed applications after {offer.durationDays} days, your pass stays active at no extra cost until you do.</p>
          </div>
          <button className="btn primary renewal-offer-cta" type="button" disabled>Renew for {aud(offer.priceCents)}</button>
          <p className="renewal-offer-note">No automatic renewal</p>
        </div>
      </article>
      <RenewalRulesPreview offer={offer} />
    </dialog>
  );
}
