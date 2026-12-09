import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

test('unlimited access lifts the per-run application cap while keeping the daily and review limits', () => {
  const source = `import {config} from ${JSON.stringify(new URL('./config.js', import.meta.url).href)};
    console.log(JSON.stringify([config.limits.maxApplicationsPerRun===Infinity,config.limits.maxApplicationsPerDay,config.limits.maxEvaluations,config.limits.pagesPerKeyword]));`;
  for (const unlimited of ['true', 'false']) {
    const result = execFileSync(process.execPath, ['--input-type=module', '-e', source], {
      env: { ...process.env, ADMIN_UNLIMITED: 'false', APPLICATIONS_UNLIMITED: unlimited,
        MAX_APPS_PER_RUN: 'none', MAX_APPS_PER_DAY: 'none', MAX_EVALUATIONS: '80', PAGES_PER_KEYWORD: '999' }, encoding: 'utf8',
    });
    assert.deepEqual(JSON.parse(result.trim().split('\n').at(-1)!), [unlimited==='true',100,80,null]);
  }
});

test('actual runner config enforces age, selected daily cap and no retired search depth for customers and admins', () => {
  const source = `import {config} from ${JSON.stringify(new URL('./config.js', import.meta.url).href)};
    console.log(JSON.stringify([config.rules.maxAgeDays,config.limits.maxApplicationsPerDay,config.limits.pagesPerKeyword]));`;
  for (const admin of ['true', 'false']) for (const unlimited of ['true', 'false']) for (const [age, daily, pages] of [['30','100','6'], ['999','999','999'], ['30','none','6'], ['30','','6']]) {
    const result = execFileSync(process.execPath, ['--input-type=module', '-e', source], {
      env: { ...process.env, ADMIN_UNLIMITED: admin, APPLICATIONS_UNLIMITED: unlimited,
        MAX_AGE_DAYS:age, MAX_APPS_PER_DAY:daily, PAGES_PER_KEYWORD:pages }, encoding:'utf8',
    });
    assert.deepEqual(JSON.parse(result.trim().split('\n').at(-1)!), [30,100,null]);
  }
});


test('ordinary runners can use the complete daily allowance without the old ten-application ceiling', () => {
  const source = `import {config} from ${JSON.stringify(new URL('./config.js', import.meta.url).href)};
    console.log(JSON.stringify([config.limits.maxApplicationsPerRun,config.limits.maxApplicationsPerDay]));`;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', source], {
    env: { ...process.env, ADMIN_UNLIMITED:'false', APPLICATIONS_UNLIMITED:'false', MAX_APPS_PER_RUN:'100', MAX_APPS_PER_DAY:'100' }, encoding:'utf8',
  });
  assert.deepEqual(JSON.parse(output.trim().split('\n').at(-1)!), [100,100]);
});

test('the worker enforces the 500-review limit, with the existing sponsored and admin allowances', () => {
  const source = `import {config} from ${JSON.stringify(new URL('./config.js', import.meta.url).href)};
    console.log(JSON.stringify([String(config.limits.maxEvaluations),config.limits.maxApplicationsPerRun,config.limits.maxApplicationsPerDay]));`;
  for (const [admin, marker, reviews, expected] of [
    ['false', '', '300', '300'],
    ['false', '', '500', '500'],
    ['false', '', '999', '500'],
    ['false', '400', '999', '400'],
    ['false', '401', '999', '500'],
    ['true', '', 'invalid', '300'],
    ['true', '', 'none', 'Infinity'],
  ]) {
    const output=execFileSync(process.execPath,['--input-type=module','-e',source],{
      env:{...process.env,ADMIN_UNLIMITED:admin,APPLICATIONS_UNLIMITED:'false',OPERATOR_MAX_EVALUATIONS:marker,MAX_EVALUATIONS:reviews,MAX_APPS_PER_RUN:'999',MAX_APPS_PER_DAY:'999'},encoding:'utf8'});
    assert.deepEqual(JSON.parse(output.trim().split('\n').at(-1)!),[expected,admin === 'true' ? 999 : 100,100]);
  }
});
