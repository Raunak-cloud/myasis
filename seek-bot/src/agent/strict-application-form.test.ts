import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'patchright';
import type { CandidateProfile, JobListing } from '../types.js';

test('strict form review lets the agent handle routine fields and requires a fresh review before a send', {timeout:40_000}, async()=>{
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
    DRY_RUN:'true',ALLOW_EXTERNAL_APPLY:'true',APPLICATION_AI_MODEL:'minimax',OPENROUTER_API_KEY:'fixture-only',MIN_SCORE:'75'});
  const {runAgentOnlyApplication}=await import('./agent-only.js');
  const {reviewContextFingerprint,reviewContentFingerprint}=await import('../review-cache.js');
  const browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:process.platform==='win32'?{channel:'chrome'}:{})});
  const previousFetch=globalThis.fetch;

  try{
    const page=await browser.newPage();
    const profile={name:'Fictional candidate',skills:[],email:'candidate@fixture.invalid'} as unknown as CandidateProfile;
    const job:JobListing={id:'strict-form-fixture',title:'Senior BI Analyst',company:'Fixture',location:'Sydney',
      url:'https://strict.fixture.invalid/apply',description:'Build Power BI reports, write SQL and own data modelling.'};
    job.fitReview={score:90,reason:'Fixture match',evidence:[],contextFingerprint:reviewContextFingerprint(profile),
      contentFingerprint:reviewContentFingerprint(job)!};
    await page.route(job.url,route=>route.fulfill({contentType:'text/html',body:'<main><h1>Senior BI Analyst</h1></main>'}));
    await page.goto(job.url);
    const {observe}=await import('./observe.js');
    const {readSavedForm}=await import('./saved-form.js');
    await page.setContent(
      '<form action="/jobs"><input name="q" role="combobox" aria-label="search: Job title, keywords, or company" value="Analyst">' +
      '<input name="l" aria-label="Edit location" value="Sydney"><button>Search</button></form>' +
      '<app-header><form id="gtm_search_box"><input aria-label="search_placeholder" placeholder="Search Job Title or Keyword">' +
      '<input placeholder="Enter Town, City or Country"></form></app-header>' +
      '<div id="main-navigation"><input id="nav-toggle-1" type="checkbox" hidden><label for="nav-toggle-1">Our organisation</label></div>' +
      '<main><form id="apply"><label for="first">First name</label><input id="first" required>' +
      '<label for="headline">Headline (Optional)</label><input id="headline">' +
      '<label><span id="extra">Additional details</span> (Optional)<textarea aria-labelledby="extra"></textarea></label>' +
      '<button type="submit">Submit application</button></form></main>' +
      '<footer><form id="selectLanguageForm" method="post"><select name="culture" aria-label="Language:"><option>English</option></select></form></footer>');
    const initial=await observe(page);
    const saved=await readSavedForm(page);
    for (const fields of [initial.fields, saved.fields]) {
      assert.deepEqual(fields.filter(f=>f.siteControl).map(f=>f.siteControl),
        ['search','search','search','search','navigation','locale']);
    }
    await page.setContent('<form><input placeholder="Job title"><input placeholder="City"></form>' +
      '<form role="search"><input name="q" aria-label="Search"><input type="file"></form>' +
      '<footer><select form="application" aria-label="Language:"><option>English</option></select></footer><form id="application"></form>');
    assert.ok((await readSavedForm(page)).fields.every(f=>!f.siteControl));
    await page.setContent('<form role="search"><input name="q" aria-label="Search"></form>' +
      '<iframe srcdoc="<label for=x>Experience with SQL</label><input id=x required>"></iframe>');
    for (const fields of [(await observe(page)).fields,(await readSavedForm(page)).fields]) {
      assert.ok(fields.some(f=>f.required && f.label==='Experience with SQL'));
    }

    await page.setContent('<main><label for="legal">Legal first name *</label><input id="legal" required>' +
      '<label for="consent">I understand and agree to the Privacy Policy.</label><input id="consent" type="checkbox" required>' +
      '<label for="letter">Optional cover letter</label><textarea id="letter"></textarea>' +
      '<button id="next" onclick="document.getElementById(&quot;salary&quot;).hidden=false">Continue</button>' +
      '<input id="salary" hidden required aria-label="Salary expectations">' +
      '<button id="send" onclick="document.body.dataset.sent=1">Submit application</button></main>');
    const send={name:'browser_click',args:{selector:'#send',sends_application:true}};
    const steps = [
      {name:'browser_fill',args:{selector:'#letter',value:'Leave this out under the candidate policy.'}},
      {name:'browser_fill',args:{selector:'#legal',value:'Fictional'}},
      {name:'browser_set_checkbox',args:{selector:'#consent',checked:true}},
      send,
      {name:'record_application_review',args:{assessment:'ready',vacancy:'The expected Senior BI Analyst form.',
        documents:'No documents requested yet.',unresolved:[],checks:[{question:'Legal first name',source_evidence:'Candidate name Fictional candidate.',
          intended_meaning:'Routine identity field',observed_value:'Fictional',conclusion:'matches'}],next_action:'Continue to next page'}},
      {name:'browser_batch',args:{actions:[{action:'click',selector:'#next',sends_application:false},
        {action:'click',selector:'#send',sends_application:true}]}},
      {name:'finish',args:{status:'skipped',reason:'Needs manual: Salary expectations is required and outside the candidate screening policy.',
        evidence:'The current employer form displays the required Salary expectations field.'}},
    ];
    let modelCalls = 0;
    const requestBodies: string[] = [];
    globalThis.fetch=async(_resource,init)=>{
      requestBodies.push(String(init?.body));
      const call=steps[modelCalls++];
      if (!call) throw Error('Unexpected model request');
      return Response.json({choices:[{message:{role:'assistant',content:null,tool_calls:[
        {id:'step-'+modelCalls,type:'function',function:{name:call.name,arguments:JSON.stringify(call.args)}}]}}],
        usage:{prompt_tokens:30,completion_tokens:10}});
    };
    const next=await runAgentOnlyApplication({page,job,profile,simulation:'isolated-form',log:()=>{}});
    assert.equal(await page.locator('#legal').inputValue(),'Fictional');
    assert.equal(await page.locator('#consent').isChecked(),true);
    assert.equal(await page.locator('#letter').inputValue(),'');
    assert.equal(await page.locator('#salary').isVisible(),true);
    assert.equal(await page.locator('body').getAttribute('data-sent'),null);
    assert.equal(next.submitPressed,false);
    assert.equal(modelCalls,steps.length,JSON.stringify(next.outcome));
    assert.ok(requestBodies[0].includes('A label alone cannot identify a screening question'));
    assert.ok(requestBodies[0].includes('Choose the no-cover-letter path when offered'));
    assert.ok(!requestBodies[0].includes('a tailored cover letter whenever supported'));
    assert.ok(requestBodies.some(body => body.includes('Candidate policy omits cover letters')));
    assert.ok(requestBodies.at(-1)?.includes('Inspect the application readback'));
    assert.match(JSON.stringify(next.outcome),/Salary expectations/);
  }finally{
    globalThis.fetch=previousFetch;
    await browser.close();
    for(const key of Object.keys(process.env))if(!(key in old))delete process.env[key];
    Object.assign(process.env,old);
    rmSync(dir,{recursive:true,force:true});
  }
});

