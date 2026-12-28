import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, appendFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { withApplicationModel } from './application-model.js';
import { completedReview, reuseCompletedReview, COMPLETED_REVIEWS_FILE, readCompletedReviews } from './completed-reviews.js';
import type { FitAssessment } from './llm.js';
import type { JobListing } from './types.js';

const job: JobListing={id:'123',platform:'seek',title:'Analyst',company:'Fixture',location:'Sydney',url:'https://www.seek.com.au/job/123',description:'Build SQL and Power BI reports.'};
const context='a'.repeat(64);
const fit=(decision:FitAssessment['decision']):FitAssessment=>({decision,shouldApply:decision==='apply',matchScore:decision==='apply'?85:30,
  reason:'Saved completed review',evidence:['Fixture evidence'],injectionSuspected:false});

test('run progress records new completed AI reviews once and preserves search totals', () => {
  const directory = mkdtempSync(join(tmpdir(), 'owtomate-review-progress-'));
  try {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { reuseCompletedReview } from ${JSON.stringify(new URL('./completed-reviews.js', import.meta.url).href)};
      import { setRunSearchProgress } from ${JSON.stringify(new URL('./run-health.js', import.meta.url).href)};
      const job = ${JSON.stringify(job)};
      const fit = ${JSON.stringify(fit('apply'))};
      const context = ${JSON.stringify(context)};
      setRunSearchProgress({ found: 18, matched: 0, sources: ['SEEK'], filters: { listingAge: 12 }, reviewLimit: 300 });
      await reuseCompletedReview(job, async () => fit, context);
      await reuseCompletedReview(job, async () => { throw Error('Must reuse completed review'); }, context);
      await reuseCompletedReview({...job,id:'456',url:'https://www.seek.com.au/job/456'}, async () => { throw Error('Temporary failure'); }, context).catch(() => {});
      setRunSearchProgress({ found: 18, matched: 1, sources: ['SEEK'], filters: { listingAge: 12 }, reviewLimit: 300 });
    `], { env: { ...process.env, DATA_DIR: directory, OWTOMATE_RUN_START_ID: '200' }, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    const health = JSON.parse(readFileSync(join(directory, 'run-health.json'), 'utf8'));
    assert.equal(health.runStartId, '200');
    assert.equal(health.reviewed, 1);
    assert.deepEqual(health.search, { found: 18, matched: 1, sources: ['SEEK'], filters: { listingAge: 12 }, reviewLimit: 300 });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('completed decisions persist across runs and restarts for unchanged employer text and preferences, with owner/source isolation',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'owtomate-completed-review-'));
  const env={...process.env,DATA_DIR:directory,APPLICATION_AI_MODEL:'celeris'};
  let calls=0;
  try{
    await withApplicationModel(env,async()=>{
      for(const decision of ['apply','skip','uncertain'] as const){
        const listing={...job,id:decision,url:`https://www.seek.com.au/job/${decision}`};
        const first=await reuseCompletedReview(listing,async()=>{calls++;return fit(decision);},context);
        const again=await reuseCompletedReview({...listing,ageDays:3},async()=>{throw Error('Do not review an unchanged job again');},context);
        assert.equal(again.decision,first.decision);assert.equal(again.reviewReused,true);
      }
      assert.equal(calls,3);
      await withApplicationModel({...env,APPLICATION_AI_MODEL:'minimax'},async()=>{
        await reuseCompletedReview({...job,id:'apply',url:'https://www.seek.com.au/job/apply'},async()=>{throw Error('An unchanged review context can reuse its assessment');},context);
      });
      // A failed response does not become a permanent rejected job.
      await assert.rejects(reuseCompletedReview(job,async()=>{throw Error('Temporary outage');},context),/Temporary outage/);
      assert.equal(completedReview(job,context),undefined);
      await Promise.all(Array.from({length:25},()=>reuseCompletedReview(job,async()=>{calls++;await new Promise(done=>setTimeout(done,5));return fit('apply');},context)));
      assert.equal(calls,4,'concurrent work for one owner is reviewed only once');
      assert.equal((await reuseCompletedReview({...job,platform:'indeed',url:'https://au.indeed.com/viewjob?jk=123'},async()=>{calls++;return fit('skip');},context)).decision,'skip');
      assert.equal(calls,5,'equal IDs on different sources must not share decisions');
      // Explicitly identified employer vacancy mirrors reuse their existing review.
      const external={...job,id:'employer',applicationUrl:'https://employer.example/jobs/abc?utm_source=seek'};
      await reuseCompletedReview(external,async()=>{calls++;return fit('apply');},context);
      await reuseCompletedReview({...external,platform:'indeed',id:'mirror',applicationUrl:'https://employer.example/jobs/abc?utm_source=indeed'},async()=>{throw Error('Same employer vacancy must reuse its decision');},context);
      await reuseCompletedReview({...external,id:'different',applicationUrl:'https://employer.example/jobs/def'},async()=>{calls++;return fit('apply');},context);
      assert.equal(calls,7,'a distinct requisition is reviewed independently');
      appendFileSync(join(directory,COMPLETED_REVIEWS_FILE),'{partial crash record');
      await reuseCompletedReview({...job,id:'after-crash',url:'https://www.seek.com.au/job/after-crash'},async()=>fit('skip'),context);
    });
    await withApplicationModel({...env,DATA_DIR:join(directory,'peer')},async()=>{
      assert.equal(completedReview(job,context),undefined);
      assert.equal((await reuseCompletedReview(job,async()=>fit('skip'),context)).decision,'skip');
    });
    const child=spawnSync(process.execPath,['--input-type=module','-e',`
      globalThis.fetch=async()=>{throw Error('No network allowed');};
      const {reuseCompletedReview}=await import(${JSON.stringify(new URL('./completed-reviews.js',import.meta.url).href)});
      for(const id of ['apply','skip','uncertain','after-crash']){
        const result=await reuseCompletedReview({...${JSON.stringify(job)},id,url:'https://www.seek.com.au/job/'+id},async()=>{throw Error('Completed review lost after process restart');},${JSON.stringify(context)});
        if(!result.reviewReused)process.exit(1);
      }
    `],{env:{...env,APPLICATION_AI_MODEL:'minimax'},encoding:'utf8'});
    assert.equal(child.status,0,child.stderr);
    assert.equal(readFileSync(join(directory,COMPLETED_REVIEWS_FILE),'utf8').split('\n').filter(s=>s.startsWith('{"key"')).length,8);
  }finally{assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep+'owtomate-completed-review-'));rmSync(directory,{recursive:true,force:true});}
});

test('unresolved company checks remain retryable while confirmed exclusions are remembered',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'owtomate-completed-review-'));
 try{await withApplicationModel({...process.env,DATA_DIR:directory},async()=>{
   await reuseCompletedReview(job,async()=>({...fit('uncertain'),companyExclusionCheck:{decision:'uncertain'} as never}),context);
   assert.equal(completedReview(job,context),undefined);
   const result=await reuseCompletedReview(job,async()=>fit('apply'),context);
   assert.equal(result.shouldApply,true);assert.equal(result.reviewReused,undefined);
   const excluded={...job,id:'excluded',url:'https://www.seek.com.au/job/excluded'};
   await reuseCompletedReview(excluded,async()=>({...fit('skip'),companyExclusionCheck:{decision:'excluded'} as never}),context);
   assert.equal(completedReview(excluded,context)?.assessment.decision,'skip');
 });}finally{assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep+'owtomate-completed-review-'));rmSync(directory,{recursive:true,force:true});}
});

test('concurrent cross-board mirrors share one review when they expose the same vacancy destination',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'owtomate-completed-review-'));let calls=0;
 try{await withApplicationModel({...process.env,DATA_DIR:directory},async()=>{
   const compute=async()=>{calls++;await new Promise(done=>setTimeout(done,10));return fit('apply');};
   const applicationUrl='https://employer.example/jobs/shared-requisition';
   const results=await Promise.all([reuseCompletedReview({...job,applicationUrl},compute,context),reuseCompletedReview({...job,platform:'indeed',id:'mirror',applicationUrl},compute,context)]);
   assert.equal(calls,1);assert.ok(results.every(x=>x.shouldApply));
 });}finally{assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep+'owtomate-completed-review-'));rmSync(directory,{recursive:true,force:true});}
});

test('the same vacancy is reviewed again after description edits or preference changes',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'owtomate-review-invalidation-'));
  try {
    await withApplicationModel({...process.env,DATA_DIR:directory},async()=>{
      const legacy={key:'listing:seek:123:context:'+context,keys:['listing:seek:123'],jobId:job.id,
        platform:job.platform,title:job.title,company:job.company,reviewedAt:new Date().toISOString(),
        contextFingerprint:context,assessment:fit('skip')};
      appendFileSync(join(directory,COMPLETED_REVIEWS_FILE),JSON.stringify(legacy)+'\n');
      assert.equal(completedReview(job,context),undefined,'a legacy rejection cannot prove the content matched');
      await reuseCompletedReview(job,async()=>fit('skip'),context);
      assert.equal(completedReview({...job,description:undefined},context),undefined,'search card cannot prove full ad is the same');
      const edited={...job,description:'Build a BI platform, data models and stakeholder dashboards.'};
      const relaxed='b'.repeat(64);
      const results=await Promise.all([
        reuseCompletedReview(edited,async()=>fit('apply'),context),
        reuseCompletedReview(job,async()=>fit('apply'),relaxed),
      ]);
      assert.ok(results.every(result=>result.shouldApply && !result.reviewReused));
      assert.equal(completedReview(job,context)?.assessment.decision,'skip');
      assert.equal(completedReview(edited,context)?.assessment.decision,'apply');
      assert.equal(completedReview(job,relaxed)?.assessment.decision,'apply');
      assert.equal(new Set(readCompletedReviews(join(directory,COMPLETED_REVIEWS_FILE)).map(row=>row.key)).size,4);
    });
  } finally {
    rmSync(directory,{recursive:true,force:true});
  }
});
