import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'patchright';
import type { CandidateProfile, JobListing } from '../types.js';

test('strict standing rules stop a saved application before an unapproved screening field can be sent', {timeout:40_000}, async()=>{
  const dir=mkdtempSync(join(tmpdir(),'strict-form-'));
  const old={...process.env};
  const instructions=[
    'Apply where SQL, Power BI and data modelling are core to the job.',
    'STEP 2: TITLE MUST MATCH ONE OF THESE','Senior BI Analyst',
    'STEP 6: FORM ANSWERS','Use only these approved answers:',
    '- Do you identify as Aboriginal and/or Torres Strait Islander? No',
    '- Work rights: Citizen',
  ].join('\n');
  Object.assign(process.env,{DATA_DIR:dir,AI_INSTRUCTIONS_B64:Buffer.from(instructions).toString('base64'),
    DRY_RUN:'true',APPLICATION_AI_MODEL:'minimax',MIN_SCORE:'75'});
  const {runAgentOnlyApplication}=await import('./agent-only.js');
  const {reviewContextFingerprint,reviewContentFingerprint}=await import('../review-cache.js');
  const browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:process.platform==='win32'?{channel:'chrome'}:{})});
  const previousFetch=globalThis.fetch;
  let modelCalls=0;
  globalThis.fetch=async()=>{modelCalls++;throw Error('The form should stop before any model request.');};
  try{
    const page=await browser.newPage();
    const profile={name:'Fictional candidate',skills:[],email:'candidate@fixture.invalid'} as unknown as CandidateProfile;
    const job:JobListing={id:'strict-form-fixture',title:'Senior BI Analyst',company:'Fixture',location:'Sydney',
      url:'https://strict.fixture.invalid/apply',description:'Build Power BI reports, write SQL and own data modelling.'};
    job.fitReview={score:90,reason:'Fixture match',evidence:[],contextFingerprint:reviewContextFingerprint(profile),
      contentFingerprint:reviewContentFingerprint(job)!};
    await page.route(job.url,route=>route.fulfill({contentType:'text/html',body:'<main><h1>Senior BI Analyst</h1><form><label for="name">First name</label><input id="name" value="Candidate"><label for="snow">How many years of Snowflake experience do you have?</label><input id="snow" type="number" required><button type="submit">Submit application</button></form></main>'}));
    await page.goto(job.url);
    const result=await runAgentOnlyApplication({page,job,profile,simulation:'isolated-form',log:()=>{}});
    assert.equal(result.outcome.status,'skipped');
    assert.match('reason' in result.outcome?result.outcome.reason:'',/needs manual: .*Snowflake experience/);
    assert.equal(result.submitPressed,false);
    assert.equal(modelCalls,0);
  }finally{
    globalThis.fetch=previousFetch;
    await browser.close();
    for(const key of Object.keys(process.env))if(!(key in old))delete process.env[key];
    Object.assign(process.env,old);
    rmSync(dir,{recursive:true,force:true});
  }
});

