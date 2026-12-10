import { useEffect, useId, useRef, useState } from 'react';
import type { LowMatchesNotice } from '../low-matches-notice';
import { MascotLogo } from './MascotLogo';
import './LowMatchesDialog.css';

interface LowMatchesDialogProps extends LowMatchesNotice {
  firstName: string;
  onSaveDismissal: () => Promise<void>;
  onDismiss: () => void;
  onReviewPreferences: () => void;
}

export function LowMatchesDialog({
  firstName, runLabel, reviewed, matches, submitted, preferencesSummary, onSaveDismissal, onDismiss, onReviewPreferences,
}: LowMatchesDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const counts = [
    { label: 'Jobs reviewed', count: reviewed },
    { label: 'Profile matches', count: matches },
    { label: 'Applications sent', count: submitted },
  ];

  useEffect(() => {
    const modal = dialog.current;
    if (!modal) return;
    modal.showModal();
    heading.current?.focus();

    let frame = 0;
    let retryTimer: number | undefined;
    let sent = false;
    let retried = false;
    let active = true;
    function scheduleReport() {
      cancelAnimationFrame(frame);
      if (sent || document.hidden || !modal?.open) return;
      // Allow a visible paint before recording the impression.
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          if (sent || document.hidden || !modal.open) return;
          sent = true;
          void fetch('/api/dashboard/low-matches/shown', {
            method: 'POST', keepalive: true, signal: AbortSignal.timeout(8_000),
          }).then((response) => {
            if (!response.ok) throw new Error('Could not record notice display');
          }).catch(() => {
            sent = false;
            if (!active || retried) return;
            retried = true;
            retryTimer = window.setTimeout(scheduleReport, 1_000);
          });
        });
      });
    }

    scheduleReport();
    document.addEventListener('visibilitychange', scheduleReport);
    window.addEventListener('online', scheduleReport);
    return () => {
      active = false;
      cancelAnimationFrame(frame);
      window.clearTimeout(retryTimer);
      document.removeEventListener('visibilitychange', scheduleReport);
      window.removeEventListener('online', scheduleReport);
    };
  }, []);

  async function finish(action: () => void) {
    if (saving) return;
    setSaving(true);
    setSaveFailed(false);
    try {
      await onSaveDismissal();
    } catch {
      setSaveFailed(true);
      setSaving(false);
      return;
    }
    dialog.current?.close();
    action();
  }

  return (
    <dialog
      ref={dialog}
      className="low-matches-dialog"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onCancel={(event) => { event.preventDefault(); void finish(onDismiss); }}
    >
      <div className="low-matches-content">
        <header className="low-matches-header">
          <span className="low-matches-mark"><MascotLogo size={42} /></span>
          <button type="button" className="low-matches-close" aria-label="Close" disabled={saving} onClick={() => void finish(onDismiss)}>
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
              <path d="m6 6 12 12M18 6 6 18" />
            </svg>
          </button>
        </header>
        <h2 id={titleId} ref={heading} tabIndex={-1}>
          {matches === 0 ? 'No jobs matched your preferences' : 'Few jobs matched your preferences'}
        </h2>
        <p id={descriptionId} className="low-matches-intro">
          Hi {firstName}, {preferencesSummary}
        </p>
        <section className="low-matches-run" aria-label="Latest run">
          <div className="low-matches-run-label"><strong>Latest run</strong><span>{runLabel}</span></div>
          <dl className="low-matches-counts">
            {counts.map(({ label, count }) => (
              <div key={label}><dt>{label}</dt><dd>{count.toLocaleString('en-AU')}</dd></div>
            ))}
          </dl>
        </section>
        <p className="low-matches-guidance">
          You may find more matches by adding related job titles or keeping your run instructions focused on your must-haves.
        </p>
        {saveFailed && <p className="low-matches-save-error" role="alert">Couldn’t save your choice. Please try again.</p>}
        <footer className="low-matches-actions">
          <button type="button" className="btn" disabled={saving} onClick={() => void finish(onDismiss)}>
            Keep my preferences
          </button>
          <button type="button" className="btn primary" disabled={saving} onClick={() => void finish(onReviewPreferences)}>
            Review preferences
          </button>
        </footer>
      </div>
    </dialog>
  );
}
