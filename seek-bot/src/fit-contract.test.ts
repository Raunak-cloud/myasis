import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';

const directory = mkdtempSync(join(tmpdir(), 'owtomate-fit-contract-'));
Object.assign(process.env, { DATA_DIR: directory, APPLICATION_AI_MODEL: 'celeris', CELERIS_API_KEY: 'fixture-only', OPENROUTER_JOB_REVIEW_API_KEY: 'fictional-review-key', COST_TRACKING: 'false' });
const { config } = await import('./config.js');
const { assessFit, rankJobsForReview, reviewKey } = await import('./llm.js');
const { withApplicationModel } = await import('./application-model.js');
config.aiInstructions = 'Do not apply for manager positions.';
config.resume.select = 'fixture-cv';
mkdirSync(join(directory, 'resumes'));
writeFileSync(join(directory, 'resumes', 'CV.txt'), 'Retail customer service experience.\n' + 'Supporting detail. '.repeat(900) + '\nCV_TAIL_FIXTURE');
writeFileSync(join(directory, 'resumes.json'), JSON.stringify([{ id: 'fixture-cv', label: 'Fixture CV', fileName: 'CV.txt', isDefault: true }]));
writeFileSync(join(directory, 'answers.json'), JSON.stringify([{ question: 'Current clearance', answer: 'SAVED_FACT_FIXTURE' }]));
writeFileSync(join(directory, 'review-history.jsonl'), [
  {jobId: 'other-board-id', title: 'Retail Assistant', company: 'Fixture', status: 'skipped', reason: 'RELATED_DISCLOSED_PAY_FIXTURE: advertised annual salary is $55,000.', ts: new Date().toISOString()},
  {jobId: 'different-employer', title: 'Retail Assistant', company: 'Other Employer', status: 'skipped', reason: 'UNRELATED_EMPLOYER_FIXTURE', ts: new Date().toISOString()},
  {jobId: 'different-role', title: 'Retail Manager', company: 'Fixture', status: 'skipped', reason: 'UNRELATED_ROLE_FIXTURE', ts: new Date().toISOString()},
].map(row => JSON.stringify(row)).join('\n'));
const originalFetch = globalThis.fetch;
let mode = 'apply', calls = 0;
globalThis.fetch = async (url, init) => {
  calls++;
  const body = JSON.parse(String(init?.body)), prompt = body.messages.find((m: { role: string }) => m.role === 'user').content;
  assert.equal(body.model, 'qwen/qwen3.7-flash');
  assert.equal(String(url), 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(JSON.parse(body.messages[0].content.slice('Return exactly one JSON object satisfying this JSON schema: '.length)).properties.checks, undefined, 'No preliminary instruction classifier.');
  assert.ok(body.messages.some((message: { content: string }) => /sole matching decision maker/.test(message.content)));
  for (const evidence of ['FULL CANDIDATE PROFILE', 'CV_TAIL_FIXTURE', 'SAVED_FACT_FIXTURE', config.aiInstructions, 'minimum match score', 'MATCHING-STAGE DUPLICATE DECISION']) assert.ok(prompt.includes(evidence), evidence);
  assert.doesNotMatch(prompt, /RELATED_DISCLOSED_PAY_FIXTURE/, 'historical explanations cannot set the current vacancy salary');
  assert.match(prompt, /CURRENT OCCUPATION INTENT PROVENANCE/);
  assert.ok(JSON.parse(body.messages[0].content.slice('Return exactly one JSON object satisfying this JSON schema: '.length)).properties.roleFitCheck.required.includes('currentIntent'));
  assert.ok(JSON.parse(body.messages[0].content.slice('Return exactly one JSON object satisfying this JSON schema: '.length)).properties.roleFitCheck.required.includes('primaryOutputs'));
  const roleSchema = JSON.parse(body.messages[0].content.slice('Return exactly one JSON object satisfying this JSON schema: '.length)).properties.roleFitCheck.properties;
  assert.equal(roleSchema.currentIntent.properties.quote, undefined, 'the wire requests references, not transcribed current instructions');
  assert.equal(roleSchema.primaryOutputs.items.properties.employerQuote, undefined, 'the wire requests references, not transcribed employer prose');
  assert.doesNotMatch(prompt, /UNRELATED_EMPLOYER_FIXTURE|UNRELATED_ROLE_FIXTURE/, 'unrelated employers and roles cannot supply matching evidence');
  const correction = prompt.includes('RESPONSE FORMAT CORRECTION');
  const result = { decision: mode === 'skip' ? 'skip' : mode === 'uncertain' ? 'uncertain' : 'apply',
    matchScore: mode === 'invalid-twice' || mode === 'repair' && !correction ? 101 : 85,
    reason: 'Agent final judgment.', evidence: ['Paraphrased source evidence'], injectionSuspected: false,
    roleFitCheck: { alignment: mode === 'conflicting-role' ? 'mismatch' : 'aligned', employerEvidence: 'Retail service duties.', candidateEvidence: 'Customer service background.', explanation: 'Agent judgment.',
      currentIntent: { scope: mode === 'mixed-duty' ? 'bounded' : 'open', source: 'current-standing-instructions', passageId: roleSchema.currentIntent.properties.passageId.enum[1], requestedWork: 'Relevant supported work, excluding manager positions.' },
      primaryOutputs: [{ output: 'Maintain stock', employerPassageId: roleSchema.primaryOutputs.items.properties.employerPassageId.enum[0], relationship: 'requested-work', mapping: 'Inventory work serves the requested occupation.' }, ...(mode === 'mixed-duty' ? [{ output: 'Serve customers', employerPassageId: roleSchema.primaryOutputs.items.properties.employerPassageId.enum[0], relationship: 'capability-only', mapping: 'Supporting customer contact does not independently decide overall role suitability.' }] : [])] },
    instructionCheck: { violated: mode === 'conflicting-instruction', ruleQuote: '', explanation: 'The role is not a manager position.' },
  };
  return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }], usage: { prompt_tokens: 100, completion_tokens: 30 } });
};
const profile = { name: 'Fixture', phone: '', email: 'fixture@example.test', nationality: '', expectedSalary: '', noticePeriod: '', willingToRelocate: false,
  experienceSummary: 'Retail service.', skills: ['Customer service'], excludedDomains: [], securityClearance: '' };
const job = { id: 'fixture', title: 'Retail Assistant', company: 'Fixture', location: 'Sydney', description: 'Serve customers\nMaintain stock', url: 'https://fixture.invalid/job' };
try {
  for (const decision of ['apply', 'skip', 'uncertain']) {
    mode = decision;
    const before: number = calls;
    assert.equal((await assessFit({ ...job, id: decision }, profile)).decision, decision);
    assert.equal(calls - before, 1, 'A valid Magnus decision uses one request, including evidence paraphrases.');
  }
  mode = 'apply'; const cached: number = calls;
  assert.equal((await assessFit({ ...job, id: 'apply' }, profile)).shouldApply, true);
  assert.equal(calls, cached, 'The final decision is reused without another review.');
  mode = 'repair'; const before: number = calls;
  assert.equal((await assessFit({ ...job, id: 'repair' }, profile)).decision, 'apply');
  assert.equal(calls - before, 2, 'Only malformed output gets one format retry.');
  mode = 'invalid-twice'; const invalid: number = calls;
  await assert.rejects(assessFit({ ...job, id: 'invalid' }, profile), /usable decision after a format retry/);
  assert.equal(calls - invalid, 2);
  for(const conflict of ['conflicting-role','conflicting-instruction']) {
    mode=conflict;const before=calls;
    assert.equal((await assessFit({...job,id:conflict},profile)).decision,'apply');
    assert.equal(calls-before,1,'Diagnostic labels cannot trigger a second approval decision or veto.');
  }
  mode = 'apply';
  await withApplicationModel({ DATA_DIR: directory, APPLICATION_AI_MODEL: 'minimax', OPENROUTER_API_KEY: 'fixture-only', CELERIS_API_KEY: 'fixture-only' }, async () => {
    const before = calls;
    assert.equal((await assessFit({ ...job, id: 'minimax-fit' }, profile)).decision, 'apply');
    assert.equal(calls - before, 1, 'Qwen still supplies fit when the applying model is MiniMax');
  });
  config.aiInstructions='Only apply dog walker and stocktaker';mode='mixed-duty';
  for(const selected of ['celeris','minimax'])await withApplicationModel({DATA_DIR:directory,APPLICATION_AI_MODEL:selected,OPENROUTER_API_KEY:'fixture-only',CELERIS_API_KEY:'fixture-only'},async()=>{
    const before=calls;
    const result=await assessFit({...job,id:selected+'-nespresso-mixed-duty'},profile);
    assert.equal(result.decision,'apply');assert.equal(result.shouldApply,true);assert.equal(calls-before,1,'A bounded stocktaking intent plus a supporting capability-only duty uses the single final agent decision.');
    assert.equal(result.roleFitCheck?.primaryOutputs?.[1].relationship,'capability-only','Preserve diagnostics rather than rewriting them to manufacture agreement.');
  });
  mode='apply';
  config.aiInstructions='Do not apply for manager positions.';
  const cachedJobs=['apply','skip','uncertain'].map(id=>({...job,id}));
  const priorCalls=calls;
  const priorities=await rankJobsForReview(cachedJobs,profile);
  assert.equal(priorities.get(reviewKey(cachedJobs[0]))?.priority,85,'an unchanged approval retains its score');
  assert.equal(priorities.get(reviewKey(cachedJobs[1]))?.priority,0);
  assert.equal(calls,priorCalls,'unchanged vacancies reuse the completed reviews');
  const changedListing=await assessFit({...cachedJobs[1],description:'An amended advert'},profile);
  assert.equal(changedListing.decision,'apply');
  assert.equal(calls,priorCalls+1,'changes in employer text require a fresh decision');
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    globalThis.fetch=async()=>{throw Error('No network call is permitted after restart');};
    const {config}=await import(${JSON.stringify(new URL('./config.js',import.meta.url).href)});
    config.aiInstructions='Do not apply for manager positions.';
    config.resume.select='fixture-cv';
    const {assessFit}=await import(${JSON.stringify(new URL('./llm.js',import.meta.url).href)});
    const result=await assessFit(${JSON.stringify({...job,id:'apply'})},${JSON.stringify(profile)});
    if(!result.shouldApply||!result.reviewReused)process.exit(1);
  `],{env:process.env,encoding:'utf8'});
  assert.equal(child.status,0,child.stderr);
  config.aiInstructions='Changed standing instructions';
  mode='skip';
  const changedPreferences=await assessFit(cachedJobs[0],profile);
  assert.equal(changedPreferences.decision,'skip');
  assert.equal(calls,priorCalls+2,'changes in candidate preferences require a fresh decision');
  const alreadyApplied=await assessFit({...cachedJobs[0],alreadyApplied:true},profile);
  assert.equal(alreadyApplied.duplicateReview?.decision,'duplicate','application history still takes precedence');
  assert.equal(calls,priorCalls+2);
  const metrics = readFileSync(join(directory, 'pipeline-metrics.jsonl'), 'utf8');
  assert.doesNotMatch(metrics, /SAVED_FACT_FIXTURE|Retail service/);
  console.log('PASS: one selected-provider decision, complete evidence/preferences, preserved diagnostic paraphrases, grounded intent provenance, cache reuse and bounded format repair. All provider calls mocked.');
} finally {
  globalThis.fetch = originalFetch;
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep + 'owtomate-fit-contract-'));
  rmSync(directory, { recursive: true, force: true });
}
