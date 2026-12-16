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
    DRY_RUN:'true',ALLOW_EXTERNAL_APPLY:'true',APPLICATION_AI_MODEL:'minimax',OPENROUTER_API_KEY:'fixture-only',MIN_SCORE:'75'});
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

    // Keep these controls visible to the browser, but separate from the
    // application in both the initial observation and the fresh send check.
    const {observe}=await import('./observe.js');
    const {readSavedForm,targetsBlankField}=await import('./saved-form.js');
    const {strictFormQuestion,strictApplicationRules,leaveBlank}=await import('../strict-application-rules.js');
    const rules=strictApplicationRules(instructions)!;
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
      assert.equal(strictFormQuestion(rules,fields,true),undefined);
    }
    const blank=saved.fields.filter(f=>leaveBlank(rules,f));
    assert.equal(blank.length,2);
    assert.equal(await targetsBlankField(page.locator('#headline'),blank),true);
    assert.equal(await targetsBlankField(page.locator('label[for=headline]'),blank),true);
    assert.equal(await targetsBlankField(page.locator('#first'),blank),false);
    await page.locator('#headline').fill('Unapproved saved value');
    assert.equal(strictFormQuestion(rules,(await readSavedForm(page)).fields,true),'Headline (Optional)');
    await page.locator('#headline').fill('');
    await page.locator('#apply').evaluate(form=>form.insertAdjacentHTML('beforeend',
      '<input type="search" aria-label="Search for a professional qualification" required>'));
    assert.match(strictFormQuestion(rules,(await readSavedForm(page)).fields,true) ?? '',/professional qualification/);
    await page.setContent('<form><input placeholder="Job title"><input placeholder="City"></form>' +
      '<form role="search"><input name="q" aria-label="Search"><input type="file"></form>' +
      '<footer><select form="application" aria-label="Language:"><option>English</option></select></footer><form id="application"></form>');
    assert.ok((await readSavedForm(page)).fields.every(f=>!f.siteControl));
    await page.setContent('<form role="search"><input name="q" aria-label="Search"></form>' +
      '<iframe srcdoc="<label for=x>Experience with SQL</label><input id=x required>"></iframe>');
    for (const fields of [(await observe(page)).fields,(await readSavedForm(page)).fields]) {
      assert.equal(strictFormQuestion(rules,fields,true),'Experience with SQL');
    }

    // Exercise the actual executor. A mistaken write must not reach even an
    // autosaving field, and the next click must re-check the new wizard step.
    await page.setContent('<form role="search"><input name="q" aria-label="Search"></form>' +
      '<main><label for="headline">Headline (Optional)</label><input id="headline">' +
      '<button id="next" onclick="document.getElementById(&quot;salary&quot;).hidden=false">Continue</button>' +
      '<input id="salary" hidden required aria-label="Salary expectations">' +
      '<button id="send" onclick="document.body.dataset.sent=1">Submit application</button></main>');
    const steps = [
      {name:'browser_fill',args:{selector:'#headline',value:'Unapproved'}},
      {name:'browser_batch',args:{actions:[{action:'click',selector:'#next',sends_application:false},
        {action:'click',selector:'#send',sends_application:true}]}},
    ];
    globalThis.fetch=async()=>{
      const call=steps[modelCalls++];
      if (!call) throw Error('Unexpected model request');
      return Response.json({choices:[{message:{role:'assistant',content:null,tool_calls:[
        {id:'step-'+modelCalls,type:'function',function:{name:call.name,arguments:JSON.stringify(call.args)}}]}}],
        usage:{prompt_tokens:30,completion_tokens:10}});
    };
    const next=await runAgentOnlyApplication({page,job,profile,simulation:'isolated-form',log:()=>{}});
    assert.equal(await page.locator('#headline').inputValue(),'');
    assert.equal(await page.locator('body').getAttribute('data-sent'),null);
    assert.equal(next.submitPressed,false);
    assert.equal(modelCalls,2,JSON.stringify(next.outcome));
    assert.match('reason' in next.outcome?next.outcome.reason:'',/needs manual: Salary expectations/);
  }finally{
    globalThis.fetch=previousFetch;
    await browser.close();
    for(const key of Object.keys(process.env))if(!(key in old))delete process.env[key];
    Object.assign(process.env,old);
    rmSync(dir,{recursive:true,force:true});
  }
});

