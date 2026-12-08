import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { withApplicationModel } from './application-model.js';
import { completedReview, rememberCompletedReview, reuseCompletedReview } from './completed-reviews.js';
import { assessFit } from './llm.js';
import { strictApplicationRules, strictFormQuestion, strictListingRejection, strictTitleRejection } from './strict-application-rules.js';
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

test('exact titles, multiline lists, explicit exceptions and core stack',()=>{
  assert.equal(strictApplicationRules('Prefer remote'), undefined);
  assert.equal(strictTitleRejection(rules,'Senior BI Analyst'), undefined);
  assert.equal(strictTitleRejection(rules,'Analytics Engineer'), undefined);
  for (const title of ['Senior Data Analyst - Finance Data', 'Senior Data Analyst – Finance Data',
    'Senior Data Analyst (Finance Data)', 'Senior Data Analyst(Finance Data)', 'Senior Data Analyst: Finance Data', 'Senior Data Analyst | Finance Data']) {
    assert.equal(strictTitleRejection(rules,title), undefined);
  }
  for (const title of ['Reporting & Analytics Manager','Data Solutions Lead - Snowflake','Data Analyst','Data Analyst - Senior Data Analyst']) {
    assert.match(strictTitleRejection(rules,title)!, /approved title list/);
  }
  assert.match(strictTitleRejection(rules, 'Senior Data Analyst - Specialist')!, /explicitly excluded/);
  assert.match(strictTitleRejection(rules, 'Senior Data Analyst - Specialists')!, /explicitly excluded/);
  assert.equal(strictListingRejection(rules,{...job,title:'Business Intelligence Analyst - Reporting'}),undefined);
  assert.match(strictListingRejection(rules,{...job,title:'Business Intelligence Analyst - Reporting',description:job.description!.replace('5 years','2 years')})!,/minimum experience/);
  assert.match(strictListingRejection(rules,{...job,title:'Reporting Analyst',description:job.description!.replace('5 years','2 years')})!,/minimum experience/);
  assert.match(strictListingRejection(rules,{...job,description:'SQL and Snowflake data modelling'})!,/all three/);
});

test('only the approved answers and routine form mechanics may pass',()=>{
  assert.equal(strictFormQuestion(rules,[field('First name'),field('Which of the following statements best describes your right to work in Australia?','Australian Citizen'),
    field('Do you identify as Aboriginal and/or Torres Strait Islander?','No')],true),undefined);
  assert.equal(strictFormQuestion(rules,[field('Experience with Snowflake')]),'Experience with Snowflake');
  assert.equal(strictFormQuestion(rules,[{...field('Write a cover letter'),required:false}]),'Write a cover letter');
  assert.equal(strictFormQuestion(rules,[field('Work rights','Temporary visa')],true),'Work rights');
  assert.equal(strictFormQuestion(rules,[field('Do you identify as a First Nations Australian?','Yes')],true),'Do you identify as a First Nations Australian?');
});

test('a changed policy cannot reuse a completed match and an out-of-list cached approval never reaches the model',async()=>{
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
      const different={...job,title:'Data Solutions Lead - Snowflake'};
      const result=await assessFit(different,{} as CandidateProfile);
      assert.equal(result.shouldApply,false);
      assert.match(result.reason,/approved title list/);
    });
  }finally{config.aiInstructions=previous;rmSync(dir,{recursive:true,force:true});}
});

