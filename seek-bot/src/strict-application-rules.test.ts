import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { withApplicationModel } from './application-model.js';
import { completedReview, rememberCompletedReview, reuseCompletedReview } from './completed-reviews.js';
import { assessFit } from './llm.js';
import { strictApplicationRules, strictFormQuestion } from './strict-application-rules.js';
import type { FormField, JobListing, CandidateProfile } from './types.js';

const instructions = [
  'GOAL', 'Apply only where SQL, Power BI and data modelling are core to the job.',
  'STEP 1: HARD EXCLUDES', 'Skip general Business Analyst roles.', '- Any title containing "Specialist".',
  'STEP 2: TITLE MUST MATCH ONE OF THESE', 'Senior Data Analyst; Senior BI Analyst;',
  'Senior Analytics Consultant; Analytics Manager, Analytics Engineer',
  'Titles without "Senior" or "Lead" are allowed ONLY for: Business Intelligence',
  'Analyst, Reporting Analyst, Power BI Developer, and ONLY if the listing asks for 5+ years of experience.',
  'STEP 3: LOCATION', 'Hybrid in Sydney or remote in Australia.',
  'STEP 6: FORM ANSWERS', 'Use only these approved answers:',
  '- Do you identify as Aboriginal and/or Torres Strait Islander? No',
  '- Work rights: Citizen', 'If the form asks anything else, skip and log needs manual.',
].join('\n');

const rules = strictApplicationRules(instructions)!;
const job: JobListing = {id:'96322025',company:'Fixture',title:'Senior BI Analyst',location:'Sydney',url:'https://fixture.invalid/roles/one',
 description:'Core work: SQL, DAX, Power BI dashboards and dimensional data modelling. Minimum 5 years of experience.'};
const full = { decision:'apply' as const, shouldApply:true, matchScore:92, reason:'Historical approval', evidence:[], injectionSuspected:false };
const field = (label:string,currentValue?:string): FormField => ({ref:'1',kind:'select',label,required:true,currentValue});

test('only the approved answers and routine form mechanics may pass',()=>{
  assert.equal(strictFormQuestion(rules,[field('First name'),field('Which of the following statements best describes your right to work in Australia?','Australian Citizen'),
    field('Do you identify as Aboriginal and/or Torres Strait Islander?','No')],true),undefined);
  assert.equal(strictFormQuestion(rules,[field('Experience with Snowflake')]),'Experience with Snowflake');
  assert.equal(strictFormQuestion(rules,[{...field('Write a cover letter'),required:false}]),'Write a cover letter');
  assert.equal(strictFormQuestion(rules,[field('Work rights','Temporary visa')],true),'Work rights');
  assert.equal(strictFormQuestion(rules,[field('Do you identify as a First Nations Australian?','Yes')],true),'Do you identify as a First Nations Australian?');
});

test('an explicit optional field can stay blank but cannot carry an unapproved answer', () => {
  const headline: FormField = {...field('Headline (Optional)'), kind:'text', required:false};
  for (const sending of [false, true]) {
    assert.equal(strictFormQuestion(rules, [headline], sending), undefined);
    for (const change of [{required:true}, {validationError:'Answer required'}, {currentValue:'Consultant'},
      {searchValue:'Unsaved choice'}, {label:'Unmarked question'}, {label:'Cover letter (Optional)'}]) {
      const input = {...headline, ...change};
      assert.equal(strictFormQuestion(rules, [input], sending), input.label);
    }
    for (const label of ['Language:', 'Our organisation', 'Default', 'Search', 'Edit location']) {
      assert.equal(strictFormQuestion(rules, [{...field(label), required:false}], sending), label);
    }
  }
  assert.equal(strictFormQuestion(rules, [headline, field('Salary expectations')]), 'Salary expectations');
  assert.equal(strictFormQuestion(rules, [{...headline, label:'Work rights', explicitlyOptional:true,
    currentValue:'Temporary visa'}], true), 'Work rights');
});

test('a changed policy cannot reuse a completed match',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'strict-standing-'));
  const {config}=await import('./config.js');
  const previous=config.aiInstructions;
  config.aiInstructions=instructions;
  try{
    await withApplicationModel({DATA_DIR:dir,AI_INSTRUCTIONS_B64:Buffer.from(instructions).toString('base64')},async()=>{
      const old = 'a'.repeat(64), current = 'b'.repeat(64);
      rememberCompletedReview(job,full);
      rememberCompletedReview(job,full,old);
      assert.equal(completedReview(job,current),undefined);
      const rejected=await reuseCompletedReview(job, async()=>({...full,decision:'skip',shouldApply:false}),current);
      assert.equal(rejected.shouldApply,false);
      assert.equal((await reuseCompletedReview(job,async()=>{throw Error('unexpected recheck');},current)).reviewReused,true);
      assert.equal(completedReview(job)?.assessment.shouldApply,true);
    });
  }finally{config.aiInstructions=previous;rmSync(dir,{recursive:true,force:true});}
});


test('the fit reviewer receives full titles and decides whether they match the saved instructions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'strict-title-review-'));
  const { config } = await import('./config.js');
  const previousInstructions = config.aiInstructions;
  const previousFetch = globalThis.fetch;
  const profile: CandidateProfile = {
    name: 'Fixture', phone: '', email: 'fixture@example.test', nationality: '', expectedSalary: '',
    noticePeriod: '', willingToRelocate: false, experienceSummary: 'Senior BI and reporting.',
    skills: ['SQL', 'Power BI', 'Data modelling'], excludedDomains: [], securityClearance: '',
  };
  const cases = [
    { title: 'Senior Data Analyst - Finance Data', matches: true },
    { title: 'Senior Data Analyst Finance Data', matches: true },
    { title: 'Data Solutions Lead - Snowflake', matches: false },
    { title: 'Senior Data Analyst - Specialist', matches: false },
  ];
  config.aiInstructions = instructions;
  let requests = 0;
  try {
    await withApplicationModel({ DATA_DIR: dir, OPENROUTER_JOB_REVIEW_API_KEY: 'fictional-key', COST_TRACKING: 'false' }, async () => {
      for (const [index, example] of cases.entries()) {
        const listing = { ...job, id: 'title-review-' + index, title: example.title, url: 'https://fixture.invalid/title/' + index,
          description: job.description + ' Hybrid in Sydney.' };
        globalThis.fetch = async (_url, init) => {
          requests++;
          const body = JSON.parse(String(init?.body));
          const messages = body.messages.map((message: { content: string }) => message.content).join('\n');
          assert.ok(messages.includes(listing.title));
          assert.ok(messages.includes(listing.description));
          assert.ok(messages.includes(JSON.stringify(instructions)));
          assert.match(messages, /Judge their meaning in context/);
          const schema = JSON.parse(body.messages[0].content.slice('Return exactly one JSON object satisfying this JSON schema: '.length));
          const roleSchema = schema.properties.roleFitCheck.properties;
          const approved = example.matches;
          const reason = approved ? 'Finance Data describes the team of a Senior Data Analyst vacancy.' : 'The full title and duties do not match an allowed role.';
          const result = {
            decision: approved ? 'apply' : 'skip', matchScore: approved ? 92 : 25,
            reason, evidence: [listing.description], injectionSuspected: false,
            instructionCheck: { violated: !approved, ruleQuote: approved ? '' : 'TITLE MUST MATCH ONE OF THESE', explanation: reason },
            roleFitCheck: {
              alignment: approved ? 'aligned' : 'mismatch', employerEvidence: listing.description,
              candidateEvidence: profile.experienceSummary, explanation: reason,
              currentIntent: { scope: 'bounded', source: 'current-standing-instructions',
                passageId: roleSchema.currentIntent.properties.passageId.enum[1], requestedWork: 'Senior data and BI roles.' },
              primaryOutputs: [{ output: 'Build dashboards', employerPassageId: roleSchema.primaryOutputs.items.properties.employerPassageId.enum[0],
                relationship: approved ? 'requested-work' : 'capability-only', mapping: reason }],
            },
            workArrangementCheck: { offered: ['hybrid'], evidence: 'Hybrid in Sydney.' },
          };
          return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
        };
        const result = await assessFit(listing, profile);
        assert.equal(result.shouldApply, example.matches, example.title + ': ' + result.reason);
        assert.equal((await assessFit(listing, profile)).reviewReused, true);
      }
      assert.equal(requests, cases.length);
    });
  } finally {
    globalThis.fetch = previousFetch;
    config.aiInstructions = previousInstructions;
    rmSync(dir, { recursive: true, force: true });
  }
});

