import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { withApplicationModel } from './application-model.js';
import { completedReview, rememberCompletedReview, reuseCompletedReview } from './completed-reviews.js';
import { assessFit } from './llm.js';
import { strictApplicationRules, strictApplicationFormPolicy } from './strict-application-rules.js';
import type { JobListing, CandidateProfile } from './types.js';

const instructions = [
  'GOAL', 'Apply only where SQL, Power BI and data modelling are core to the job.',
  'STEP 1: HARD EXCLUDES', 'Skip general Business Analyst roles.', '- Any title containing "Specialist".',
  'Skip roles whose main duties include sales operations.',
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
test('standing form policy preserves the approved answers and asks the agent to review the actual control', () => {
  assert.equal(rules.approvedAnswers.get('work rights'), 'citizen');
  assert.equal(rules.approvedAnswers.get('aboriginal identity'), 'no');
  const policy = strictApplicationFormPolicy(instructions);
  assert.ok(policy.includes(instructions));
  assert.match(policy, /label alone cannot identify a screening question/i);
  assert.match(policy, /required screening question with no approved answer stops/i);
});

test('a changed policy cannot reuse a completed match',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'strict-standing-'));
  const {config}=await import('./config.js');
  const previous=config.aiInstructions;
  config.aiInstructions=instructions;
  try{
    await withApplicationModel({DATA_DIR:dir,AI_INSTRUCTIONS_B64:Buffer.from(instructions).toString('base64')},async()=>{
      const old = 'a'.repeat(64), current = 'b'.repeat(64);
      rememberCompletedReview(job,full,old);
      assert.equal(completedReview(job,current),undefined);
      const rejected=await reuseCompletedReview(job, async()=>({...full,decision:'skip',shouldApply:false}),current);
      assert.equal(rejected.shouldApply,false);
      assert.equal((await reuseCompletedReview(job,async()=>{throw Error('unexpected recheck');},current)).reviewReused,true);
      assert.equal(completedReview(job,old)?.assessment.shouldApply,true);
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
    { title: 'Senior BI Analyst', matches: false, proposedMatch: true,
      description: 'Build Power BI reports. Current designated certification is mandatory.' },
    { title: 'Senior BI Analyst - Commercial Data', matches: false, proposedMatch: true,
      description: 'Build Power BI dashboards with SQL and data modelling. Own weekly sales pipeline metrics, discount analysis and recommendations.',
      blocker: 'The hire owns sales operations analysis as a primary duty.' },
    { title: 'Senior BI Analyst - Shared Data Platform', matches: true,
      description: 'Own the company-wide SQL and Power BI service, its semantic models and quality monitoring. Sales is one of many teams that use the service.' },
  ];
  config.aiInstructions = instructions;
  let requests = 0;
  try {
    await withApplicationModel({ DATA_DIR: dir, OPENROUTER_JOB_REVIEW_API_KEY: 'fictional-key', COST_TRACKING: 'false' }, async () => {
      for (const [index, example] of cases.entries()) {
        const listing = { ...job, id: 'title-review-' + index, title: example.title, url: 'https://fixture.invalid/title/' + index,
          description: (example.description ?? job.description) + ' Hybrid in Sydney.' };
        writeFileSync(join(dir,'review-history.jsonl'),JSON.stringify({
          ts:new Date().toISOString(),jobId:listing.id,title:listing.title,company:listing.company,
          status:'skipped',reason:'Optional letter previously misclassified as mandatory',
        })+'\n');
        globalThis.fetch = async (_url, init) => {
          requests++;
          const body = JSON.parse(String(init?.body));
          const messages = body.messages.map((message: { content: string }) => message.content).join('\n');
          assert.ok(messages.includes(listing.description));
          assert.ok(messages.includes(JSON.stringify(instructions)));
          assert.doesNotMatch(messages, /Optional letter previously misclassified as mandatory/);

          if (messages.includes('REVIEW MAIN DUTIES FOR EXCLUSIONS')) {
            assert.match(messages, /business function of the primary duties/);
            assert.doesNotMatch(messages, /Finance Data describes the team/);
            assert.doesNotMatch(messages, /"title":/);
            return Response.json({ choices: [{ message: { content: JSON.stringify({
              decision: example.blocker ? 'skip' : 'confirm',
              reason: example.blocker ?? 'No excluded primary function.',
              evidence: [listing.description],
            }) } }] });
          }
          assert.ok(messages.includes(listing.title));
          if (messages.includes('REVIEW A PROPOSED APPLICATION MATCH')) {
            assert.equal(example.blocker, undefined);
            const decision = example.matches ? 'confirm' : 'skip';
            return Response.json({ choices: [{ message: { content: JSON.stringify({decision,
              reason: example.matches ? 'The primary work and required evidence align.' : 'The ad requires a current credential with no candidate evidence.',
              evidence: [listing.description]}) } }] });
          }
          const schema = JSON.parse(body.messages[0].content.slice('Return exactly one JSON object satisfying this JSON schema: '.length));
          assert.match(messages, /Judge their meaning in context/);
          const roleSchema = schema.properties.roleFitCheck.properties;
          const approved = example.proposedMatch ?? example.matches;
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
        if (example.blocker) assert.equal(result.reason, example.blocker);
        assert.equal((await assessFit(listing, profile)).reviewReused, true);
      }
      const proposedMatches = cases.filter(example => example.matches || example.proposedMatch);
      assert.equal(requests, cases.length + proposedMatches.length + proposedMatches.filter(example => !example.blocker).length);
    });
  } finally {
    globalThis.fetch = previousFetch;
    config.aiInstructions = previousInstructions;
    rmSync(dir, { recursive: true, force: true });
  }
});

