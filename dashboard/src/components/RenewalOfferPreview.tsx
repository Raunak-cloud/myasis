import { useEffect, useRef } from 'react';
import { aud, PAID_PLANS } from '../pricing';
import { MascotLogo } from './MascotLogo';
import './RenewalOfferPreview.css';

export interface RenewalOffer {
  priceCents: number;
  minimumSubmissions: number;
}

export function RenewalOfferPreview({ name, offer, onClose }: { name: string; offer: RenewalOffer; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const firstName = name.trim().split(/\s+/)[0];
  const planName = PAID_PLANS['intensive-pass'].name;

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
        <div className="renewal-offer-intro">
          <MascotLogo size={40} />
          <div>
            <p>{firstName ? `${firstName}, your renewal offer` : 'Your renewal offer'}</p>
            <h2 id="renewal-preview-title">{planName}</h2>
          </div>
        </div>
        <div className="renewal-offer-price">
          <strong>{aud(offer.priceCents)}</strong>
          <span>One-time payment · one month</span>
        </div>
        <div className="renewal-offer-terms">
          <h3>At least {offer.minimumSubmissions} confirmed applications</h3>
          <p>If you’re below {offer.minimumSubmissions} new confirmed submissions after one month, your pass stays active at no extra cost until you reach {offer.minimumSubmissions}.</p>
        </div>
        <button className="btn primary renewal-offer-cta" type="button" disabled>Renew for {aud(offer.priceCents)}</button>
        <p className="renewal-offer-note">No automatic renewal</p>
      </article>
    </dialog>
  );
}
