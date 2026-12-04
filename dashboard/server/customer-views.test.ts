import { test } from 'node:test';
import assert from 'node:assert/strict';
import { customerActivity } from '../src/activity.js';
import { customerPreparedReview, customerSigninSession, customerApplicationActions } from './customer-views.js';
import type { PreparedApplication } from '../../seek-bot/src/application-review-types.js';

test('customer activity uses product events and keeps raw console output private', () => {
  const activity = customerActivity([
    { seq: 1, stream: 'sys', text: '▶ starting live run' },
    { seq: 2, stream: 'out', text: '38 unique listings discovered' },
    { seq: 3, stream: 'out', text: '✓ 90 · Analyst @ Example Employer' },
    { seq: 4, stream: 'out', text: '→ Applying: Analyst @ Example Employer' },
    { seq: 5, stream: 'err', text: '✗ error: openrouter.ai inference failed sk-or-v1-fixturesecret' },
    { seq: 6, stream: 'sys', text: 'browser CDP listening at 10.0.0.2::9222, C:/Users/fixture/files' },
  ]);
  assert.equal(activity.summary.found, 38);
  assert.equal(activity.summary.suitable, 1);
  assert.equal(activity.finishHint, 'Finished with issues');
  assert.match(JSON.stringify(activity), /Analyst|Example Employer/);
  assert.doesNotMatch(JSON.stringify(activity), /10\.0\.0\.2|C:\/Users\/|CDP|openrouter|fixturesecret|durationMs/);
});

test('prepared reviews preserve what the customer approves while excluding operator evidence', () => {
  const draft = { revision: 'fixture-revision', formUrl: 'https://employer.example/form?token=fixture-secret',
    job: { id: '1', title: 'Engineer', company: 'Employer', location: 'Sydney', url: 'https://jobs.example/1?job=1&seek-token=fixture-secret',
      applicationUrl: 'https://employer.example/form?token=fixture-secret' },
    answers: [{ question: 'Availability', answer: 'Two weeks' }], coverLetter: 'My application', resume: 'Resume.pdf',
    resumeHash: 'fixture-hash', resumeId: 'fixture-resume-id', autoRunId: 'fixture-run', bonusRunId: 'fixture-bonus',
    documents: [{ fileId: 'fixture-document' }], documentRestorations: [{ actorUserId: 'fixture-operator' }],
  } as unknown as PreparedApplication;
  const view = customerPreparedReview({ id: 'draft', status: 'ready', detail: 'Playwright error at /home/private',
    operator_hold: { reason: 'private note', actorUserId: 'fixture-operator' }, application: draft });
  assert.equal(view.application.revision, draft.revision);
  assert.equal(view.application.job.url, 'https://jobs.example/1?job=1');
  assert.deepEqual(view.application.answers, draft.answers);
  assert.equal(view.application.complimentary, true);
  assert.deepEqual(view.operator_hold, { reason: 'This application needs a review before it can be sent.' });
  assert.doesNotMatch(JSON.stringify(view), /fixture-secret|fixture-hash|fixture-document|fixture-operator|private note|fixture-bonus|Playwright/);
  const blocked = customerPreparedReview({ id: 'blocked', status: 'failed', detail: 'Image CAPTCHA is still visible.', application: draft });
  assert.equal(blocked.status, 'failed');
  assert.equal(blocked.detail, null);
});

test('browser sign-in needs its session password but does not publish desktop infrastructure', () => {
  const session = customerSigninSession({ id: 'session', userId: 'owner', target: 'seek', display: 97, vncPort: 5951,
    startedAt: 1, expiresAt: 2, password: 'temporary-owner-password', unlimited: false, revision: 1, state: 'failed',
    message: 'VNC at 10.0.0.2:5951 did not answer' })!;
  assert.equal(session.password, 'temporary-owner-password');
  assert.doesNotMatch(JSON.stringify(session), /5951|10\.0\.0\.2|vncPort|userId|display|unlimited/i);
  const list = customerApplicationActions([{ kind: 'resume-uploaded', at: 'now', site: 'employer.example',
    detail: 'private document path', internal: 'internal secret' }]);
  assert.equal(list[0].detail, 'Uploaded your resume.');
  assert.doesNotMatch(JSON.stringify(list), /private document path|internal secret/);
});
