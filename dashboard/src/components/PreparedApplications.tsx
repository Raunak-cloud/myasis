import { useCallback, useEffect, useState } from 'react';
import { AdzunaAttribution } from './AdzunaAttribution';
import { COVER_LETTER_INSTRUCTION_WORD_LIMIT, instructionWordCount } from '../../../seek-bot/src/cover-letter-policy.js';
import { plainReason, preparedStatusLabel, userFacingError } from '../run-messages';
import { decodeSettingText, encodeSettingText } from '../runSettings';
import { securityRetryRemaining, type SecurityRetry } from '../securityRetry';
import { SecurityRetryControl } from './SecurityRetryControl';
interface Review {
  id: string; status: string; detail: string | null;
  operator_hold?: { reason: string } | null;
  security_retry?: SecurityRetry | null;
  application: {
    bonusRunId?:string;
    complimentary?: boolean;
    revision: string; job: { id?: string; platform?: string; title: string; company: string; location: string; url: string };
    resume?: string; coverLetter?: string; answers: Array<{ question: string; answer: string }>;
    preparation?: { version:1; stage:'job-and-letter'; access:'no-login-required'|'signed-in'; checkedAt:string; checkedUrl:string }
      | {version:2;stage:'job-and-letter';access:'not-checked';listingUrl:string}
      | import('../../../seek-bot/src/guest-applications.js').GuestAccessProof;
    email?: { to: string; subject: string; attachCoverLetter?: boolean };
  };
}

export function PreparedApplications({ running, onStarted, onCountChange, canChangeCoverLetterMode }: { running: boolean; onStarted: () => void; onCountChange: (count: number) => void; canChangeCoverLetterMode: boolean | undefined }) {
  const [reviews, setReviews] = useState<Review[]>([]);
  const [clock, setClock] = useState(Date.now);
  const [serverOffset, setServerOffset] = useState(0);
  const now = clock + serverOffset;
  const hasCooldown = reviews.some(item => securityRetryRemaining(item.security_retry, now) > 0);
  useEffect(() => {
    if (!hasCooldown) return;
    const tick = () => setClock(Date.now());
    const timer = window.setInterval(tick, 1000);
    window.addEventListener('focus', tick);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', tick); };
  }, [hasCooldown]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [editing, setEditing] = useState<{ id: string; revision: string; text: string } | null>(null);
  const [instructions, setInstructions] = useState('');
  const [savedInstructions, setSavedInstructions] = useState('');
  const [coverLetterMode, setCoverLetterMode] = useState<'tailored' | 'reuse'>('tailored');
  const [savedCoverLetterMode, setSavedCoverLetterMode] = useState<'tailored' | 'reuse'>('tailored');
  const [reusableLetter, setReusableLetter] = useState('');
  const [savedReusableLetter, setSavedReusableLetter] = useState('');
  const [preferencesLoaded, setPreferencesLoaded] = useState(false);
  const [savingInstructions, setSavingInstructions] = useState(false);
  const [notice, setNotice] = useState('');
  const words = instructionWordCount(instructions);
  const encodedLetter = encodeSettingText(reusableLetter);
  const letterTooLong = encodedLetter.length > 20_000;
  const modeChanged = canChangeCoverLetterMode === true && (coverLetterMode !== savedCoverLetterMode || reusableLetter !== savedReusableLetter);
  const preferencesChanged = instructions !== savedInstructions || modeChanged;
  useEffect(() => {
    let alive = true;
    void fetch('/api/settings').then(async response => {
      if (!response.ok) throw new Error('Could not load cover letter instructions.');
      const data = await response.json();
      if (alive) {
        const mode = data.COVER_LETTER_MODE === 'reuse' ? 'reuse' : 'tailored';
        const letter = decodeSettingText(data.COVER_LETTER_TEXT_B64 ?? '');
        setInstructions(data.COVER_LETTER_INSTRUCTIONS ?? ''); setSavedInstructions(data.COVER_LETTER_INSTRUCTIONS ?? '');
        setCoverLetterMode(mode); setSavedCoverLetterMode(mode); setReusableLetter(letter); setSavedReusableLetter(letter); setPreferencesLoaded(true);
      }
    }).catch(reason => { if (alive) setError(reason.message); });
    return () => { alive = false; };
  }, []);
  const load = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch('/api/application-reviews', { signal });
    if (!response.ok) throw new Error('Could not load prepared applications.');
    const data = await response.json();
    if (!Array.isArray(data.applications)) throw new Error('Could not load prepared applications.');
    const applications: Review[] = data.applications;
    if (signal?.aborted) return;
    const serverTime = Date.parse(data.serverNow ?? '');
    if (Number.isFinite(serverTime)) { setServerOffset(serverTime - Date.now()); setClock(Date.now()); }
    setReviews(applications);
    setLoading(false); setLoadError('');
    onCountChange(applications.filter(item => item.status === 'ready' && !item.operator_hold).length);
    setSelected(previous => new Set([...previous].filter(id => applications.some(item => item.id === id && item.status === 'ready' && !item.operator_hold))));
  }, [onCountChange]);
  const editingLetter = editing !== null;
  useEffect(() => {
    if (editingLetter || busy) return;
    const controller = new AbortController();
    const refresh = () => { void load(controller.signal).catch(() => { if (!controller.signal.aborted) { setLoadError('Could not load prepared applications. Please try again.'); setLoading(false); } }); };
    refresh();
    const timer = window.setInterval(refresh, 10000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [running, load, editingLetter, busy]);
  const chosen = reviews.filter(item => item.status === 'ready' && !item.operator_hold && selected.has(item.id));
  async function saveInstructions() {
    if (savingInstructions || !preferencesLoaded || !preferencesChanged || words > COVER_LETTER_INSTRUCTION_WORD_LIMIT
      || (modeChanged && (letterTooLong || coverLetterMode === 'reuse' && !reusableLetter.trim()))) return;
    setSavingInstructions(true); setError(''); setNotice('');
    try {
      const updates = { COVER_LETTER_INSTRUCTIONS: instructions,
        ...(modeChanged ? { COVER_LETTER_MODE: coverLetterMode, COVER_LETTER_TEXT_B64: encodedLetter } : {}) };
      const response = await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ updates }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not save cover letter instructions.');
      if (modeChanged && (data.settings?.COVER_LETTER_MODE !== coverLetterMode || data.settings?.COVER_LETTER_TEXT_B64 !== encodedLetter)) {
        throw new Error('Could not save cover letter settings. Please try again.');
      }
      const saved = data.settings?.COVER_LETTER_INSTRUCTIONS ?? instructions.trim();
      setInstructions(saved); setSavedInstructions(saved);
      if (modeChanged) { setSavedCoverLetterMode(coverLetterMode); setSavedReusableLetter(reusableLetter); }
      setNotice(modeChanged ? 'Cover letter settings saved.' : 'Instructions saved for future cover letters.');
    } catch (reason) { setError((reason as Error).message); }
    finally { setSavingInstructions(false); }
  }
  async function saveLetter() {
    if (!editing || busy || running || !editing.text.trim()) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const response = await fetch('/api/application-reviews/cover-letter', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: editing.id, revision: editing.revision, coverLetter: editing.text }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not save the cover letter.');
      setReviews(previous => previous.map(item => item.id === editing.id ? { ...item, application: data.application } : item));
      setSelected(previous => { const next = new Set(previous); next.delete(editing.id); return next; });
      const ready = reviews.find(item => item.id === editing.id)?.status === 'ready';
      setEditing(null); setNotice(ready ? 'Cover letter saved. Select the application when you are ready to apply.' : 'Cover letter saved. The submission status is unchanged.');
    } catch (reason) { setError((reason as Error).message); }
    finally { setBusy(false); }
  }
  async function decide(action: 'submit' | 'dismiss', retry?: Review) {
    const applications = retry ? [{ id: retry.id, revision: retry.application.revision, retry: true }]
      : chosen.map(item => ({ id: item.id, revision: item.application.revision }));
    if (busy || running || editing || !applications.length || retry && (action !== 'submit' || retry.status !== 'failed' || retry.operator_hold || securityRetryRemaining(retry.security_retry, now) > 0)) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const response = await fetch(`/api/application-reviews/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: action === 'submit', applications }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not save your choice.');
      setSelected(new Set());
      await load();
      if (action === 'submit') onStarted();
    } catch (reason) { setError((reason as Error).message); }
    finally { setBusy(false); }
  }
  return <section className="card prepared-applications" aria-label="Prepared applications">
    <details className="prepared-letter-preferences"><summary>Cover letter instructions</summary>
      <form onSubmit={event => { event.preventDefault(); void saveInstructions(); }}>
        {preferencesLoaded && canChangeCoverLetterMode !== undefined && (canChangeCoverLetterMode ? <fieldset className="prepared-letter-mode">
          <legend>Cover letter setting</legend>
          <label><input type="radio" name="prepared-cover-letter-mode" checked={coverLetterMode === 'tailored'} disabled={savingInstructions}
            onChange={() => { setCoverLetterMode('tailored'); setNotice(''); }}/> Tailored by AI</label>
          <label><input type="radio" name="prepared-cover-letter-mode" checked={coverLetterMode === 'reuse'} disabled={savingInstructions}
            onChange={() => { setCoverLetterMode('reuse'); setNotice(''); }}/> Reuse one letter</label>
        </fieldset> : <p className="prepared-letter-mode job-meta">Current setting: <strong>Tailored by AI</strong></p>)}
        {canChangeCoverLetterMode && coverLetterMode === 'reuse' && <>
          <label htmlFor="prepared-reusable-letter">Letter to reuse</label>
          <textarea id="prepared-reusable-letter" rows={7} maxLength={12000} value={reusableLetter} disabled={!preferencesLoaded || savingInstructions}
            aria-invalid={modeChanged && (!reusableLetter.trim() || letterTooLong)} onChange={event => { setReusableLetter(event.target.value); setNotice(''); }}/>
          {modeChanged && letterTooLong && <span className="job-meta" role="alert">The letter is too long to save.</span>}
        </>}
        <label htmlFor="cover-letter-instructions">Instructions for all future cover letters</label>
        <textarea id="cover-letter-instructions" rows={3} maxLength={2000} value={instructions} disabled={!preferencesLoaded || savingInstructions}
          aria-describedby="cover-letter-instructions-count" aria-invalid={words > COVER_LETTER_INSTRUCTION_WORD_LIMIT}
          onChange={event => { setInstructions(event.target.value); setNotice(''); }}/>
        <div className="prepared-editor-actions"><span className="job-meta" id="cover-letter-instructions-count">{words} / {COVER_LETTER_INSTRUCTION_WORD_LIMIT} words</span>
          <button className="btn" type="submit" disabled={!preferencesLoaded || savingInstructions || !preferencesChanged || words > COVER_LETTER_INSTRUCTION_WORD_LIMIT || (modeChanged && (letterTooLong || coverLetterMode === 'reuse' && !reusableLetter.trim()))}>{savingInstructions ? 'Saving…' : modeChanged ? 'Save settings' : 'Save instructions'}</button></div>
      </form>
    </details>
    {reviews.length > 0 && <p className="job-meta prepared-intro">Review and select the jobs you want to apply to.</p>}
    {error && <div className="banner banner-bad" role="alert">{userFacingError(error)}</div>}
    {loadError && <div className="banner banner-bad" role="alert">{loadError}</div>}
    {loading && <p role="status">Loading prepared applications…</p>}
    {notice && <p className="job-meta prepared-notice" role="status">{notice}</p>}
    {!loading && !loadError && !reviews.length && <div className="prepared-empty"><p>No prepared applications yet.</p><a className="btn" href="/?tab=run">Apply page</a></div>}
    {reviews.map(item => {
      const normalizeText = (text: string) => text.replace(/\s+/g, ' ').trim();
      const coverLetter = normalizeText(item.application.coverLetter || '');
      const answers = item.application.answers.filter(answer => !coverLetter || normalizeText(answer.answer) !== coverLetter);
      return <article className={`prepared-application${item.status === 'ready' && !item.operator_hold && selected.has(item.id) ? ' selected' : ''}`} key={item.id}>
      <label className="prepared-choice"><input type="checkbox" aria-label={`Select ${item.application.job.title} at ${item.application.job.company}`}
        disabled={item.status !== 'ready' || Boolean(item.operator_hold) || running || busy} checked={!item.operator_hold && selected.has(item.id)}
        onChange={event => setSelected(previous => { const next = new Set(previous); if (event.target.checked) next.add(item.id); else next.delete(item.id); return next; })}/>
        <span className="prepared-job"><strong>{item.application.job.title}</strong><span className="job-meta">{item.application.job.company} · {item.application.job.location}</span>{(item.application.complimentary || item.application.bonusRunId)&&<span className="bonus-run-tag">Bonus run · Complimentary</span>}</span>
      </label>
      <span className={`prepared-status ${item.operator_hold ? 'held' : item.status}`}>{item.operator_hold ? 'Needs review' : preparedStatusLabel(item.status, running)}</span>
      <AdzunaAttribution platform={item.application.job.platform} jobId={item.application.job.id} />
      {(item.operator_hold?.reason || item.detail) && <p className="job-meta prepared-detail">{plainReason(item.operator_hold?.reason || item.detail || '')}</p>}
      {item.status === 'failed' && !item.operator_hold && <SecurityRetryControl retry={item.security_retry} now={now}
        disabled={running || busy || Boolean(editing)} onRetry={() => void decide('submit', item)} />}
      <details><summary>Review application</summary>
        <div className="prepared-content">
        {item.application.preparation?.stage==='job-and-letter' && <p className="job-meta">{item.application.preparation.version===3
          ? `${item.application.preparation.access==='guest-confirmed'?'Guest application confirmed.':'Application access confirmed.'} Your cover letter is prepared. The form will be filled when you choose Apply.`
          : 'Job matched and cover letter prepared from the listing. When you choose Apply, the agent will open the application, handle any required sign-in and fill the form.'}</p>}
        {item.application.email && <p className="job-meta">Email application<br/>To: {item.application.email.to}<br/>Subject: {item.application.email.subject}<br/>Attachments: resume{item.application.email.attachCoverLetter ? ' and cover letter' : ''}</p>}
        <p className="job-meta">Resume: {item.application.resume || 'No resume recorded'}</p>
        {/^https?:\/\//i.test(item.application.job.url) && <p><a href={item.application.job.url} target="_blank" rel="noreferrer">View job listing ↗</a></p>}
        <div className="prepared-letter-heading"><h3>Cover letter</h3>{!item.operator_hold && ['ready', 'failed'].includes(item.status) && editing?.id !== item.id && <button type="button" className="btn" disabled={running || busy || Boolean(editing)}
          onClick={() => { setEditing({ id: item.id, revision: item.application.revision, text: item.application.coverLetter ?? '' }); setNotice(''); }}>Edit cover letter</button>}</div>
        {editing?.id === item.id ? <div className="prepared-letter-editor">
          <textarea aria-label={`Cover letter for ${item.application.job.title} at ${item.application.job.company}`} rows={18} maxLength={20_000} value={editing.text}
            disabled={busy || running} onChange={event => setEditing({ ...editing, text: event.target.value })}/>
          <div className="prepared-editor-actions"><button type="button" className="btn" disabled={busy} onClick={() => setEditing(null)}>Cancel</button>
            <button type="button" className="btn primary" disabled={busy || running || !editing.text.trim()} onClick={() => void saveLetter()}>{busy ? 'Saving…' : 'Save cover letter'}</button></div>
        </div> : item.application.coverLetter ? <p style={{ whiteSpace: 'pre-wrap' }}>{item.application.coverLetter}</p> : <p className="job-meta">No cover letter recorded.</p>}
        {answers.length > 0 && <><h3>Answers</h3>
        <dl>{answers.map((answer, index) => <div key={index}><dt>{answer.question}</dt><dd style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{answer.answer}</dd></div>)}</dl></>}
        </div>
      </details>
    </article>;
    })}
    {chosen.length > 0 && !editing && <div className="prepared-actions">
      <button type="button" className="btn" disabled={busy || running || Boolean(editing) || !chosen.length} onClick={() => void decide('dismiss')}>Skip selected</button>
      <button type="button" className="btn primary" disabled={busy || running || Boolean(editing) || !chosen.length} onClick={() => void decide('submit')}>{busy ? 'Saving…' : `Apply to ${chosen.length} job${chosen.length === 1 ? '' : 's'}`}</button>
    </div>}
  </section>;
}
