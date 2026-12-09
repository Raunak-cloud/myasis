import { applyRunPolicy, automaticRunsPerDay, deriveEntitlements, effectivePlatforms, PLATFORMS_CHOSEN_KEY, EMPLOYER_SOURCES_CHOSEN_KEY, SCHEDULED_MIN_SCORE } from './entitlements.js';
import { manualRunRefusal, runControlRefusal } from './start-run.js';
import { PLAN_LIMITS, PLAN_PRESENTATION } from '../src/pricing.js';
import { matchThresholdError } from '../src/runSettings.js';

let failures = 0;
function check(label: string, condition: boolean): void {
  if (!condition) failures += 1;
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}`);
}

const saved = {
  KEYWORDS: 'medical receptionist',
  EXCLUDED_COMPANIES: 'Acme, Example Bank',
  PLATFORMS: 'seek',
  TARGET_ROLE: 'legacy hidden role',
  ONSITE_CITY: 'Sydney',
  MIN_SCORE: '22',
  MAX_AGE_DAYS: '3',
  MAX_EVALUATIONS: '150',
  COVER_LETTER_MODE: 'reuse',
  AI_INSTRUCTIONS_B64: 'ZG9udCBhcHBseSBmb3Igc2VuaW9yIHJvbGVz',
};

const freePolicy = { tier: 'standard' as const, fineTune: false, advancedFilters: false, indeedApplications: false, evaluationsPerRun: PLAN_LIMITS.free.evaluationsPerRun, maxApplicationsPerRunOverride: null };
const essentialPolicy = { tier: 'standard' as const, fineTune: false, advancedFilters: false, indeedApplications: false, evaluationsPerRun: PLAN_LIMITS['essential-pass'].evaluationsPerRun, maxApplicationsPerRunOverride: null };
const jobSearchPolicy = { tier: 'standard' as const, fineTune: false, advancedFilters: true, indeedApplications: true, evaluationsPerRun: PLAN_LIMITS['job-search-pass'].evaluationsPerRun, maxApplicationsPerRunOverride: null, maxApplicationsPerDay:50 };
const intensivePolicy = { tier: 'intensive' as const, employerSources: true, fineTune: true, advancedFilters: true, indeedApplications: true, evaluationsPerRun: PLAN_LIMITS['intensive-pass'].evaluationsPerRun, maxApplicationsPerRunOverride: null };
const adminPolicy = { tier: 'admin' as const, employerSources: true, fineTune: true, advancedFilters: true, indeedApplications: true, evaluationsPerRun: null, maxApplicationsPerRunOverride: null };

for (const policy of [freePolicy, essentialPolicy, jobSearchPolicy, intensivePolicy, adminPolicy]) {
  for (const trigger of ['manual', 'auto'] as const) {
    check(`${policy.tier} ${trigger} overrides cannot exceed three search titles`,
      applyRunPolicy({ ...saved, KEYWORDS: 'AI Engineer, Web Developer, Python Developer, Frontend Developer' }, policy, trigger).KEYWORDS
      === 'AI Engineer, Web Developer, Python Developer');
  }
}

const standardManual = applyRunPolicy(saved, freePolicy, 'manual');
check('standard accounts keep their job preferences', standardManual.KEYWORDS === saved.KEYWORDS);
check('standard accounts keep their excluded companies', standardManual.EXCLUDED_COMPANIES === saved.EXCLUDED_COMPANIES);
check('standard accounts keep their location preference', standardManual.ONSITE_CITY === saved.ONSITE_CITY);
check('removed target roles cannot influence standard runs', standardManual.TARGET_ROLE === '');
check('standard accounts cannot retain a custom match threshold', standardManual.MIN_SCORE !== saved.MIN_SCORE);
check('standard accounts cannot retain custom evaluation limits', standardManual.MAX_EVALUATIONS !== saved.MAX_EVALUATIONS);
check('standard accounts cannot retain custom cover-letter behavior', standardManual.COVER_LETTER_MODE !== saved.COVER_LETTER_MODE);
check('standard accounts cannot retain fine-tuning prompts', standardManual.AI_INSTRUCTIONS_B64 === '');

const scheduled = applyRunPolicy(saved, freePolicy, 'auto');
check('Free and Essential scheduled applications require a 60 percent match', scheduled.MIN_SCORE === String(SCHEDULED_MIN_SCORE) && applyRunPolicy(saved, essentialPolicy, 'auto').MIN_SCORE === '60');
for (const policy of [jobSearchPolicy, intensivePolicy]) for (const trigger of ['manual', 'auto'] as const) {
  for (const score of ['60', '70', '75', '100']) {
    check(`${policy.tier} ${trigger} honours a ${score}% match threshold`, applyRunPolicy({ ...saved, MIN_SCORE: score }, policy, trigger).MIN_SCORE === score);
  }
  for (const [score, expected] of [['22', '60'], ['101', '100'], ['invalid', '60']]) {
    check(`${policy.tier} ${trigger} bounds a legacy ${score} threshold`, applyRunPolicy({ ...saved, MIN_SCORE: score }, policy, trigger).MIN_SCORE === expected);
  }
}
for (const value of ['59', '101', '', 'NaN', 'Infinity', '-1']) check(`an invalid ${JSON.stringify(value)} match threshold is rejected`, matchThresholdError(value) !== null);
for (const value of ['60', '70', '100']) check(`a ${value}% match threshold is valid`, matchThresholdError(value) === null);
check('standard scheduled runs cannot inherit fine-tuning prompts', scheduled.AI_INSTRUCTIONS_B64 === '');

const intensive = applyRunPolicy({ ...saved, MIN_SCORE: '70' }, intensivePolicy, 'manual');
check('Intensive accounts keep their fine tuning', intensive.MIN_SCORE === '70');
check('Intensive live runs keep the saved prompt', intensive.AI_INSTRUCTIONS_B64 === saved.AI_INSTRUCTIONS_B64);
check('removed target roles cannot influence Intensive runs', intensive.TARGET_ROLE === '');
check('Get Owtomated runs assess up to 500 jobs', intensive.MAX_EVALUATIONS === '500');

for (const trigger of ['manual', 'auto'] as const) {
  check(`admin ${trigger} runs default to 300 reviews`,
    applyRunPolicy({ KEYWORDS: saved.KEYWORDS }, adminPolicy, trigger).MAX_EVALUATIONS === '300');
}

const admin = applyRunPolicy({ ...saved, MAX_EVALUATIONS: '500' }, adminPolicy, 'manual');
check('admins keep a review limit they set, unclamped', admin.MAX_EVALUATIONS === '500');
check('admins have the global daily ceiling even when per-run applications are unlimited', admin.MAX_APPS_PER_RUN === '100' && admin.MAX_APPS_PER_DAY === '100');
const adminBlank = applyRunPolicy({ ...saved, MAX_EVALUATIONS: '', MAX_APPS_PER_RUN: '0', MAX_APPS_PER_DAY: ' ' }, adminPolicy, 'manual');
check('empty optional admin limits mean none; the daily ceiling stays 100', adminBlank.MAX_EVALUATIONS === 'none' && adminBlank.MAX_APPS_PER_RUN === '100' && adminBlank.MAX_APPS_PER_DAY === '100');
const adminTyped = applyRunPolicy({ ...saved, MAX_APPS_PER_RUN: '30', MAX_APPS_PER_DAY: '80' }, adminPolicy, 'manual');
check('legacy admin per-run values cannot reduce the daily application allowance', adminTyped.MAX_APPS_PER_RUN === '100' && adminTyped.MAX_APPS_PER_DAY === '80');
for (const policy of [intensivePolicy, adminPolicy]) {
  const high = applyRunPolicy({ ...saved, MAX_AGE_DAYS:'99', MAX_APPS_PER_DAY:'999', PAGES_PER_KEYWORD:'99' }, policy, 'auto');
  check(`${policy.tier} legacy settings obey the 30-day and 100-application maximums and ignore retired depth`, high.MAX_AGE_DAYS === '30' && high.MAX_APPS_PER_DAY === '100' && high.PAGES_PER_KEYWORD === undefined);
  const boundary = applyRunPolicy({ ...saved, MAX_AGE_DAYS:'30', MAX_APPS_PER_DAY:'100', PAGES_PER_KEYWORD:'6' }, policy, 'auto');
  check(`${policy.tier} can use the age and daily upper boundaries`, boundary.MAX_AGE_DAYS === '30' && boundary.MAX_APPS_PER_DAY === '100' && boundary.PAGES_PER_KEYWORD === undefined);
}
check('Active Search listing-age settings also stop at 30 days', applyRunPolicy({ ...saved, MAX_AGE_DAYS:'99' }, jobSearchPolicy, 'auto').MAX_AGE_DAYS === '30');

const standardAuto = applyRunPolicy(saved, freePolicy, 'auto');
check('Free runs assess up to 300 jobs', standardAuto.MAX_EVALUATIONS === '300');
check('Free first-run policy also assesses up to 300 jobs', standardManual.MAX_EVALUATIONS === '300');
check('Essential runs assess up to 300 jobs', applyRunPolicy(saved, essentialPolicy, 'auto').MAX_EVALUATIONS === '300');
const adminAuto = applyRunPolicy({ ...saved, MAX_EVALUATIONS: '100' }, adminPolicy, 'auto');
check('admin scheduled runs keep their review limit and the global daily ceiling', adminAuto.MAX_EVALUATIONS === '100' && adminAuto.MAX_APPS_PER_DAY === '100');
check('admin scheduled runs keep their own match threshold', adminAuto.MIN_SCORE === saved.MIN_SCORE);
check('admin scheduled live runs keep the saved prompt', adminAuto.AI_INSTRUCTIONS_B64 === saved.AI_INSTRUCTIONS_B64);
const jobSearchAuto = applyRunPolicy(saved, jobSearchPolicy, 'auto');
const activeFiltered = applyRunPolicy({ ...saved, MIN_SCORE: '88' }, jobSearchPolicy, 'auto');
check('Free runs stay on SEEK', scheduled.PLATFORMS === 'seek');
check('Active Search runs use SEEK and Indeed', jobSearchAuto.PLATFORMS === 'seek,indeed');
check('Active Search runs assess up to 300 jobs', jobSearchAuto.MAX_EVALUATIONS === '300');
for(const trigger of ['manual','auto'] as const){
  const limited=applyRunPolicy({...saved,MAX_APPS_PER_DAY:'999'},jobSearchPolicy,trigger);
  check(`Active Search ${trigger} cannot exceed 50 daily applications`,limited.MAX_APPS_PER_DAY==='50'&&limited.MAX_APPS_PER_RUN==='50');
}
check('Active Search advertises its enforced daily cap',PLAN_PRESENTATION['job-search-pass'].features.includes('Daily limit: 50 applications'));
check('Active Search keeps its advanced listing-age filter', jobSearchAuto.MAX_AGE_DAYS === '3');
check('Active Search can raise its scheduled match threshold', activeFiltered.MIN_SCORE === '88');
check('Active Search still cannot save Intensive standing instructions', jobSearchAuto.AI_INSTRUCTIONS_B64 === '');
check('free accounts receive one scheduled run', automaticRunsPerDay('standard') === 1);
check('Essential accounts receive two scheduled runs', automaticRunsPerDay('standard', 'essential') === 2);
check('Active Search accounts receive three scheduled runs', automaticRunsPerDay('standard', 'active') === 3);
check('admins receive four scheduled runs', automaticRunsPerDay('admin') === 4);
check('Intensive includes three automatic runs', automaticRunsPerDay('intensive') === 3);

const intensiveFacts = {
  admin: false,
  billing: { paid: {
    remaining: 100,
    employerSiteRemaining: 20,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    hasActivePass: true,
    hasActiveEssentialPass: false,
    hasActiveJobSearchPass: false,
    hasActiveIntensivePass: true,
  } },
  autoRunsUsedToday: 0,
  autoApplyPaused: false,
  hasSuccessfulRun: true,
  overrides: { evaluationsPerRun: null, maxApplicationsPerRun: null },
  searchTermSuggestionsLeft: null,
};
const intensiveEntitlements = deriveEntitlements(intensiveFacts);
const adminEntitlements = deriveEntitlements({ ...intensiveFacts, admin: true });
const freeEntitlements = deriveEntitlements({ ...intensiveFacts, hasSuccessfulRun: false,
  billing: { paid: { ...intensiveFacts.billing.paid, remaining: 0, employerSiteRemaining: 0, expiresAt: null,
    hasActivePass: false, hasActiveEssentialPass: false, hasActiveJobSearchPass: false, hasActiveIntensivePass: false } },
});
check('new Free accounts receive up to 300 reviews per run and per scheduled day', freeEntitlements.evaluationsPerRun === 300 && freeEntitlements.scheduledJobsPerDay === 300);
check('a failed empty free onboarding run remains retryable', freeEntitlements.firstRunRequired && manualRunRefusal(freeEntitlements) === null);
check('free accounts receive one daily run and SEEK-only access', freeEntitlements.autoRunsPerDay === 1 && !freeEntitlements.indeedApplications);
const essentialEntitlements = deriveEntitlements({ ...intensiveFacts,
  billing: { paid: { ...intensiveFacts.billing.paid, hasActiveIntensivePass: false, hasActiveEssentialPass: true } },
});
const activeEntitlements = deriveEntitlements({ ...intensiveFacts,
  billing: { paid: { ...intensiveFacts.billing.paid, hasActiveIntensivePass: false, hasActiveJobSearchPass: true } },
});
check('editable plans expose a 60% minimum', activeEntitlements.scheduledMinScore === 60 && intensiveEntitlements.scheduledMinScore === 60);
check('Active Search derives a 50-application daily cap',activeEntitlements.maxApplicationsPerDay===50);
check('Get Owtomated derives a 100-application daily cap',intensiveEntitlements.maxApplicationsPerDay===100);
check('Free and Essential expose the 60% minimum', freeEntitlements.scheduledMinScore === 60 && essentialEntitlements.scheduledMinScore === 60);
check('Essential allows two runs and up to 600 reviews per day', essentialEntitlements.autoRunsPerDay === 2 && essentialEntitlements.evaluationsPerRun === 300 && essentialEntitlements.scheduledJobsPerDay === 600);
check('Active Search allows three runs and up to 900 reviews per day', activeEntitlements.autoRunsPerDay === 3 && activeEntitlements.evaluationsPerRun === 300 && activeEntitlements.scheduledJobsPerDay === 900);
check('Get Owtomated allows three runs and up to 1500 reviews per day', intensiveEntitlements.autoRunsPerDay === 3 && intensiveEntitlements.evaluationsPerRun === 500 && intensiveEntitlements.scheduledJobsPerDay === 1500);
for (const plan of [freeEntitlements, essentialEntitlements, intensiveEntitlements]) {
  check(`${plan.autoRunsPerDay}-run customers cannot bypass scheduled spacing with a direct manual start`, runControlRefusal('manual', plan)?.status === 403);
  check(`${plan.autoRunsPerDay}-run customers can confirm prepared applications after their run allowance is used`, runControlRefusal('manual', { ...plan, autoRunsUsedToday: plan.autoRunsPerDay }, true) === null);
}
check('customers start their runs manually', intensiveEntitlements.manualRuns);
check('administrators can start runs manually', adminEntitlements.manualRuns);
check('admin manual runs do not wait for the scheduled daily run allowance', runControlRefusal('manual', { ...adminEntitlements, autoRunsUsedToday: 999 }) === null);
const newCustomerEntitlements = deriveEntitlements({ ...intensiveFacts, hasSuccessfulRun: false });
check('a new customer must start the first run', newCustomerEntitlements.firstRunRequired);
check('a completed setup or first run never enables scheduling', deriveEntitlements({ ...intensiveFacts, autoApplyPaused: true }).autoApplyPaused && intensiveEntitlements.canPauseAutoApply);
check('a new customer is allowed to start that first run', manualRunRefusal(newCustomerEntitlements) === null);
check('customers can start later runs within their daily allowance', manualRunRefusal(intensiveEntitlements) === null);
check('scheduler authorization is checked against the durable schedule at actual start', runControlRefusal('auto', intensiveEntitlements) === null);
check('manual discovery cannot bypass the saved schedule', runControlRefusal('manual', intensiveEntitlements)?.status === 403);
check('manual starts cannot exceed the plan daily run allowance', runControlRefusal('manual', { ...freeEntitlements, autoRunsUsedToday: 1 })?.status === 403);
check('confirming prepared jobs does not spend another daily run', runControlRefusal('manual', { ...freeEntitlements, autoRunsUsedToday: 1 }, true) === null);

// Old per-run application overrides must not restore the retired cap.
const freeWithOverride = { ...freePolicy, maxApplicationsPerRunOverride: 2 };
const overridden = applyRunPolicy(saved, freeWithOverride, 'manual');
check('legacy free per-run overrides no longer reduce the daily allowance', overridden.MAX_APPS_PER_RUN === '100');
const intensiveWithOverride = { ...intensivePolicy, maxApplicationsPerRunOverride: 1 };
const overriddenIntensive = applyRunPolicy({ ...saved, MAX_APPS_PER_RUN: '10' }, intensiveWithOverride, 'manual');
check('legacy Intensive per-run values no longer restrict normal runs', overriddenIntensive.MAX_APPS_PER_RUN === '100');
// The same rule applies to administrator accounts.
const adminWithOverride = applyRunPolicy(saved, { ...adminPolicy, maxApplicationsPerRunOverride: 3 }, 'manual');
check('legacy admin overrides cannot restore a separate application cap', adminWithOverride.MAX_APPS_PER_RUN === '100');
const adminReviewOverride = applyRunPolicy({ ...saved, MAX_EVALUATIONS: '' }, { ...adminPolicy, evaluationsPerRun: 50 }, 'manual');
check('a review override caps an admin account that set no limit of its own', adminReviewOverride.MAX_EVALUATIONS === '50');
const adminOverrideWins = applyRunPolicy(
  { ...saved, MAX_EVALUATIONS: '500', MAX_APPS_PER_RUN: '30' },
  { ...adminPolicy, evaluationsPerRun: 50, maxApplicationsPerRunOverride: 3 },
  'manual',
);
check('review overrides remain independent of the daily application allowance', adminOverrideWins.MAX_EVALUATIONS === '50' && adminOverrideWins.MAX_APPS_PER_RUN === '100');
const adminNoOverride = applyRunPolicy({ ...saved, MAX_EVALUATIONS: '' }, adminPolicy, 'manual');
check('an admin with no override still has no limit', adminNoOverride.MAX_EVALUATIONS === 'none' && adminNoOverride.MAX_APPS_PER_RUN === '100');
const adminOverrideAuto = applyRunPolicy(saved, { ...adminPolicy, evaluationsPerRun: 50 }, 'auto');
check('a review override holds for an admin\'s scheduled runs too', adminOverrideAuto.MAX_EVALUATIONS === '50');

// What a manual run posts goes through the plan, not around it.
const posted = applyRunPolicy({ ...saved, MAX_EVALUATIONS: '40', PLATFORMS: 'seek' }, intensivePolicy, 'manual');
check('a posted evaluation count cannot lower or raise Get Owtomated', posted.MAX_EVALUATIONS === '500');
check('a posted default board list still includes the Indeed an Intensive Pass pays for', posted.PLATFORMS === 'seek,indeed,greenhouse,workday');

// A board list the account picked is used exactly as picked (Rinu Thapa unticked Indeed and got it anyway, 5 Oct).
const chosenSeek = applyRunPolicy({ ...saved, PLATFORMS: 'seek' }, jobSearchPolicy, 'manual', true);
check('SEEK alone, picked by the account, stays SEEK alone on a pass that includes Indeed', chosenSeek.PLATFORMS === 'seek');
check('Indeed alone, picked by the account, stays Indeed alone', applyRunPolicy({ ...saved, PLATFORMS: 'indeed' }, intensivePolicy, 'manual', true, true).PLATFORMS === 'indeed');
check('the plan default still adds Indeed when nothing was picked', effectivePlatforms({ PLATFORMS: 'seek' }, jobSearchPolicy) === 'seek,indeed');
check('nothing saved at all: the plan default', effectivePlatforms({}, jobSearchPolicy) === 'seek,indeed' && effectivePlatforms({}, freePolicy) === 'seek');
check('a picked SEEK-only list is reported as SEEK only', effectivePlatforms({ PLATFORMS: 'seek', [PLATFORMS_CHOSEN_KEY]: '1', [EMPLOYER_SOURCES_CHOSEN_KEY]: '1' }, intensivePolicy) === 'seek');
check('a free account is never given Indeed', effectivePlatforms({ PLATFORMS: 'seek' }, freePolicy) === 'seek');

check('new and existing Get Owtomated accounts default to all employer sources',
  effectivePlatforms({}, intensivePolicy).endsWith('greenhouse,workday') &&
  effectivePlatforms({PLATFORMS:'seek', [PLATFORMS_CHOSEN_KEY]:'1'}, intensivePolicy) === 'seek,greenhouse,workday');
check('both run modes honor explicit employer source opt-out', ['manual','auto'].every(trigger =>
  applyRunPolicy({...saved,PLATFORMS:'seek'}, intensivePolicy, trigger as 'manual'|'auto', true, true).PLATFORMS === 'seek'));
check('expiry removes employer sources and preserves the saved preference',
  effectivePlatforms({PLATFORMS:'seek,greenhouse,workday',[PLATFORMS_CHOSEN_KEY]:'1',[EMPLOYER_SOURCES_CHOSEN_KEY]:'1'}, freePolicy) === 'seek');
check('Essential and Active Search include guest employer sites and all three job boards',
  [essentialEntitlements, activeEntitlements].every(plan => plan.employerSources && plan.employerGuestOnly && plan.indeedApplications && plan.joraSignIn
    && effectivePlatforms({ JORA_BETA_ENABLED: 'true' }, plan) === 'seek,indeed,jora,greenhouse'));
check('Get Owtomated and admin have full employer-source access, and legacy Free keeps its existing sources',
  intensiveEntitlements.employerSources && !intensiveEntitlements.employerGuestOnly && adminEntitlements.employerSources && !freeEntitlements.employerSources);

// Every number a plan advertises is the number the server enforces.
const said = (plan: keyof typeof PLAN_PRESENTATION) => PLAN_PRESENTATION[plan].features.join(' | ');
check('Active Search and Get Owtomated advertise the editable 60-100% range', ['job-search-pass', 'intensive-pass'].every(plan => said(plan as keyof typeof PLAN_PRESENTATION).includes('Choose your minimum match score: 60% to 100%')));
check('Free says the scheduled run and reviews it gets', said('free').includes('1 scheduled run each day') && said('free').includes(`up to ${PLAN_LIMITS.free.evaluationsPerRun} jobs`));
check('Essential says it gets two scheduled runs and up to 300 reviews per run', said('essential-pass').includes('2 scheduled runs each day') && said('essential-pass').includes('up to 300 jobs'));
check('Active Search says the scheduled runs and reviews it gets', said('job-search-pass').includes(`Up to ${automaticRunsPerDay('standard', 'active')} scheduled runs`) && said('job-search-pass').includes(`up to ${PLAN_LIMITS['job-search-pass'].evaluationsPerRun} jobs`));
check('Get Owtomated says scheduled runs, both modes, 500 reviews and no separate employer-site limit', said('intensive-pass').includes('Up to 3 scheduled runs') && said('intensive-pass').includes('Semi auto') && said('intensive-pass').includes('up to 500 jobs') && said('intensive-pass').includes('No separate employer-site limit'));
check('no plan says each month', !Object.values(PLAN_PRESENTATION).some((plan) => plan.features.some((feature) => /each month|a month|monthly/i.test(feature))));


for (const policy of [freePolicy, essentialPolicy, jobSearchPolicy, intensivePolicy, adminPolicy]) {
  for (const trigger of ['auto', 'manual'] as const) for (const oldCap of ['1', '2', '5', '10', 'none', '999']) {
    const actual = applyRunPolicy({ ...saved, MAX_APPS_PER_RUN: oldCap }, { ...policy, maxApplicationsPerRunOverride: 2 }, trigger);
    check(`${policy.tier} ${trigger} ignores a legacy ${oldCap} application cap`, actual.MAX_APPS_PER_RUN === String('maxApplicationsPerDay' in policy?policy.maxApplicationsPerDay:100));
  }
}

console.log(`\n${failures} failure(s)`);
process.exit(failures ? 1 : 0);
