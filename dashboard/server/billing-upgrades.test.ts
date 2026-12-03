import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import Stripe from 'stripe';
import { getPool } from './db/index.js';
import { activeBillingPass, declinePersonalRenewal, managedCheckout } from './billing-checkouts.js';
import { fulfillPayment } from './billing-fulfillment.js';
import { quoteCheckout, billingOffers, DAY_MS, type ActivePass } from './billing-policy.js';
import { billingStatus, handleStripeWebhook } from './billing.js';
import { accountDailyApplicationLimit } from './application-daily-limit.js';
import { consumeApplicationCredit } from './application-credits.js';
import { insertApplicationRow, markApplicationUnconfirmed } from './db/records.js';
import { PAID_PLANS, planDailyApplicationLimit, type PassPlanKey } from '../src/pricing.js';

// The deployment host has real analytics credentials. Fixture payments must
// never be reported as real conversions, even when run on that host.
process.env.REDDIT_CONVERSION_TOKEN = '';

const now = Date.now();
const pool = getPool();
const schema = `billing_upgrades_${randomUUID().replaceAll('-', '')}`;
(pool as unknown as { options: { options: string } }).options.options = `-c search_path=${schema}`;
const sql = readFileSync(new URL('./db/schema.sql', import.meta.url), 'utf8');
before(async () => {
  await pool.query(`CREATE SCHEMA ${schema}`);
  await pool.query(sql);
  await pool.query(`INSERT INTO users(id,email) SELECT id,'fixture-'||id||'@fixture.invalid' FROM generate_series(1,30) id`);
});
after(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await pool.end(); });

const env = { mode: 'test' as const, baseUrl: 'https://fixture.invalid', automaticTax: false };
const sessions = new Map<string, Stripe.Checkout.Session>();
const keys = new Map<string, string>();
const requests: Stripe.Checkout.SessionCreateParams[] = [];
const refunds = new Map<string, string>();
let loseResponse = false;
let rejectRequest = false;
const fake = {
  checkout: { sessions: {
    async create(params: Stripe.Checkout.SessionCreateParams, options: { idempotencyKey: string }) {
      assert.equal(params.payment_method_collection, undefined, 'one-time Checkout rejects this subscription-only option');
      if (rejectRequest) { rejectRequest = false; throw Object.assign(new Error('Fixture invalid Stripe request'), { type: 'StripeInvalidRequestError' }); }
      if (keys.has(options.idempotencyKey)) return sessions.get(keys.get(options.idempotencyKey)!)!;
      requests.push(params);
      const id = `cs_fixture_${randomUUID()}`;
      const amount = params.line_items![0].price_data!.unit_amount!;
      const session = { id, url: `https://checkout.stripe.com/fixture/${id}`, mode: params.mode,
        livemode: false, status: 'open', payment_status: 'unpaid', amount_total: amount, amount_subtotal: amount,
        currency: 'aud', metadata: params.metadata, created: Math.floor(Date.now()/1000),
        payment_intent: amount > 0 ? `pi_${id}` : null, subscription: null, customer_details: null } as Stripe.Checkout.Session;
      sessions.set(id, session); keys.set(options.idempotencyKey, id);
      if (loseResponse) { loseResponse = false; throw new Error('Fixture lost the response after Stripe created checkout'); }
      return session;
    },
    async retrieve(id: string) { const session = sessions.get(id); assert.ok(session); return session; },
    async expire(id: string) { const session = sessions.get(id)!; assert.equal(session.status, 'open'); session.status = 'expired'; session.url = null; return session; },
  } },
  refunds: { async create(params: { payment_intent: string }, options: { idempotencyKey: string }) {
    const id = refunds.get(options.idempotencyKey) ?? `re_${params.payment_intent}`;
    refunds.set(options.idempotencyKey, id); return { id, status: 'succeeded' };
  } },
} as unknown as Stripe;
const user = (id: number) => ({ id: String(id), email: `fixture-${id}@fixture.invalid` });
async function checkout(id: number, key: PassPlanKey, options = {}) { return managedCheckout(pool, fake, user(id), key, false, env, options); }
function paid(id: string, discounted?: number) {
  const session = sessions.get(id)!; assert.equal(session.status, 'open');
  if (discounted !== undefined) session.amount_total = discounted;
  session.status = 'complete'; session.payment_status = session.amount_total === 0 ? 'no_payment_required' : 'paid';
  return session;
}
async function seed(id: number, key: PassPlanKey, left = 15, days = 30, amount: number = PAID_PLANS[key].priceCents, used = 0) {
  const purchase = (await pool.query(`INSERT INTO billing_purchases(user_id,stripe_checkout_session_id,plan_key,applications_granted,amount_paid)
    VALUES($1,$2,$3,$4,$5) RETURNING id`, [id, `seed_${randomUUID()}`, key, PAID_PLANS[key].applications, amount])).rows[0].id;
  const end = new Date(now + left * DAY_MS).toISOString(), start = new Date(now - (days-left)*DAY_MS).toISOString();
  const grant = (await pool.query(`INSERT INTO application_credit_grants(user_id,purchase_id,credits_total,credits_used,expires_at,created_at)
    VALUES($1,$2,$3,$4,$5,$6) RETURNING id::text`, [id,purchase,PAID_PLANS[key].applications,used,end,start])).rows[0].id;
  return { grant, end, purchase };
}

test('proration credits the existing tier price, uses integer cents and preserves the remaining period', () => {
  const pass: ActivePass = { grantId: '1', planKey: 'essential-pass', expiresAt: new Date(now+15*DAY_MS).toISOString(),
    periodStartedAt: new Date(now-15*DAY_MS).toISOString(), priceCents: 990, durationMs: 30*DAY_MS, applications: 50 };
  const half = quoteCheckout('job-search-pass', pass, false, now);
  assert.equal(half.amountCents, 800); assert.equal(half.additionalApplications, 75); assert.equal(half.expiresAt, pass.expiresAt);
  assert.equal(half.additionalEmployerSiteApplications, 5);
  assert.equal(quoteCheckout('job-search-pass', { ...pass, expiresAt: new Date(now+30*DAY_MS).toISOString() }, false, now).amountCents, 1599);
  assert.equal(quoteCheckout('job-search-pass', { ...pass, expiresAt: new Date(now+DAY_MS/2).toISOString() }, false, now).amountCents, 0, 'waive subminimum differences, never add a future charge');
  assert.equal(quoteCheckout('intensive-pass', { ...pass, planKey: 'job-search-pass', priceCents: 2499, durationMs: 60*DAY_MS, applications: 200, expiresAt: new Date(now+30*DAY_MS).toISOString() }, false, now).amountCents, 6451);
  assert.equal(quoteCheckout('job-search-pass', { ...pass, priceCents: 0 }, false, now).amountCents, 800, 'a granted pass retains its full tier value');
  assert.equal(quoteCheckout('job-search-pass', { ...pass, priceCents: 790 }, false, now).amountCents, 800, 'a discount must not increase the upgrade gap');
  assert.throws(() => quoteCheckout('essential-pass', pass, false, now), /already active/);
  assert.throws(() => quoteCheckout('essential-pass', { ...pass, planKey: 'job-search-pass' }, false, now), /downgrade/);
  assert.throws(() => quoteCheckout('job-search-pass', { ...pass, expiresAt: null }, false, now), /no expiry/);
  assert.throws(() => quoteCheckout('job-search-pass', { ...pass, expiresAt: new Date(now+20*60_000).toISOString() }, false, now), /too soon/);
  assert.ok(Object.values(billingOffers(null,true,now)).every(offer => offer.kind === 'blocked'));
});

test('one-time purchases reuse a checkout across tabs and grant only once across concurrent callbacks', async () => {
  const count = requests.length;
  const [first, second] = await Promise.all([checkout(2,'essential-pass'), checkout(2,'essential-pass')]);
  assert.equal(first.id, second.id); assert.equal(requests.length, count+1);
  const request = requests.at(-1)!;
  assert.equal(request.mode, 'payment'); assert.equal(request.payment_method_collection, undefined);
  assert.equal(request.subscription_data, undefined); assert.equal(request.payment_intent_data?.setup_future_usage, undefined);
  assert.equal('recurring' in request.line_items![0].price_data!, false);
  assert.equal(request.line_items![0].price_data!.unit_amount, 1900);
  assert.match(request.line_items![0].price_data!.product_data!.description!, /10 employer-site applications \(guest forms only\)/);
  paid(first.id);
  const result = await Promise.all([fulfillPayment(pool,fake,first.id,'2'),fulfillPayment(pool,fake,first.id,'2')]);
  assert.equal(result.filter(value => value.fulfilled).length, 1);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM billing_purchases WHERE user_id=2')).rows[0].n, 1);
  assert.equal((await billingStatus('2')).paid.employerSiteRemaining, 10);
  await assert.rejects(checkout(2,'essential-pass'), /already active/);
});

test('upgrades preserve expiry and unused credits; a second upgrade uses the full target rate rather than the first gap payment', async () => {
  const source = await seed(1,'essential-pass',15,30,990,20);
  await pool.query(sql);
  const active = await activeBillingPass(pool,'1');
  const offer = quoteCheckout('job-search-pass',active,false,now);
  const session = await checkout(1,'job-search-pass', { quotedAt: now, sourceGrantId: source.grant, amountCents: offer.amountCents, expiresAt: source.end });
  assert.equal(sessions.get(session.id)!.amount_total, 800);
  assert.equal(requests.at(-1)!.allow_promotion_codes, false);
  paid(session.id);
  const result = await fulfillPayment(pool,fake,session.id,'1');
  assert.equal(result.kind,'upgrade'); assert.equal(result.applications,75); assert.equal(result.expiresAt,source.end);
  const balances = (await pool.query('SELECT sum(credits_total-credits_used)::int AS n FROM application_credit_grants WHERE user_id=1')).rows[0].n;
  assert.equal(balances,105);
  const next = await activeBillingPass(pool,'1');
  assert.equal(next!.durationMs,30*DAY_MS); assert.equal(next!.priceCents,3499);
  assert.equal((await billingStatus('1')).paid.employerSiteRemaining, 15);
  const gold = quoteCheckout('intensive-pass',next,false,now);
  assert.equal(gold.amountCents,3226); assert.equal(gold.expiresAt,source.end);
  await assert.rejects(checkout(1,'essential-pass'),/downgrade/);
  await assert.rejects(checkout(1,'job-search-pass'),/already active/);
  const premium = await checkout(1,'intensive-pass', { quotedAt: now, sourceGrantId: next!.grantId, amountCents: gold.amountCents, expiresAt: gold.expiresAt });
  paid(premium.id); await fulfillPayment(pool,fake,premium.id,'1');
  const status = await billingStatus('1');
  assert.equal(status.paid.unlimitedApplications,true); assert.equal(status.paid.expiresAt,source.end);
  assert.ok(Object.values(status.offers!).every(value => value.kind === 'blocked'));
  const before = (await pool.query('SELECT credits_total FROM application_credit_grants WHERE purchase_id IN (SELECT id FROM billing_purchases WHERE user_id=1 AND purchase_kind=\'upgrade\') ORDER BY id')).rows;
  await pool.query(sql);
  assert.deepEqual((await pool.query('SELECT credits_total FROM application_credit_grants WHERE purchase_id IN (SELECT id FROM billing_purchases WHERE user_id=1 AND purchase_kind=\'upgrade\') ORDER BY id')).rows,before,'legacy backfill cannot refill prorated upgrade grants');
});

test('the highest existing lower pass receives its allowance once, and guest applications consume both ledgers', async () => {
  await seed(15, 'essential-pass');
  const active = await seed(15, 'job-search-pass');
  await seed(16, 'essential-pass', -1);
  await pool.query('INSERT INTO new_user_trials (user_id) VALUES (15)');
  await pool.query(sql);
  const grant = (await pool.query('SELECT purchase_id, credits_total, expires_at FROM employer_site_credit_grants WHERE user_id=15')).rows[0];
  assert.equal(grant.purchase_id, active.purchase);
  assert.equal(grant.credits_total, 20);
  assert.equal(grant.expires_at.toISOString(), active.end);
  assert.equal((await billingStatus('16')).paid.employerSiteRemaining, 0);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await consumeApplicationCredit(client, '15', true);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  await pool.query(sql);
  const balance = await billingStatus('15');
  assert.equal(balance.paid.employerSiteRemaining, 19, 'schema reruns preserve usage');
  assert.equal(balance.paid.remaining, 249, 'employer applications consume one ordinary credit too');
  assert.equal(balance.free.used, 0, 'the paid employer benefit does not spend free trial credits');
});

test('changing an unpaid selection expires the older link; paid but unconfirmed sessions block another payment', async () => {
  const old = await checkout(3,'essential-pass');
  const newer = await checkout(3,'job-search-pass');
  assert.equal(sessions.get(old.id)!.status,'expired');
  paid(newer.id);
  const count = requests.length;
  await assert.rejects(checkout(3,'intensive-pass'), /being confirmed/);
  assert.equal(requests.length,count);
  await fulfillPayment(pool,fake,newer.id,'3');
});

test('a lost Stripe response resumes the same persisted request and idempotency key', async () => {
  loseResponse = true;
  const count = requests.length;
  await assert.rejects(checkout(4,'essential-pass'), /lost the response/);
  const recovered = await checkout(4,'essential-pass');
  assert.ok(recovered.url); assert.equal(requests.length,count+1);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM billing_checkout_intents WHERE user_id=4')).rows[0].n,1);
});

test('a rejected provider request releases the pending slot so a corrected checkout can be created', async () => {
  rejectRequest = true;
  await assert.rejects(checkout(10,'essential-pass'), /invalid Stripe request/);
  assert.equal((await pool.query("SELECT state FROM billing_checkout_intents WHERE user_id=10")).rows[0].state,'failed');
  const corrected = await checkout(10,'essential-pass');
  assert.ok(corrected.url);
});

test('server rejects tampered, future, expired and stale quotes; an expired pass cannot silently turn a quoted upgrade into full price', async () => {
  const source = await seed(5,'essential-pass');
  const quote = quoteCheckout('job-search-pass',await activeBillingPass(pool,'5'),false,now);
  const count = requests.length;
  await assert.rejects(checkout(5,'job-search-pass',{ quotedAt: Date.now()+60_000 }), /expired/);
  await assert.rejects(checkout(5,'job-search-pass',{ quotedAt: now-11*60_000 }), /expired/);
  await assert.rejects(checkout(5,'job-search-pass',{ quotedAt: now, amountCents: 1 }), /changed/);
  await assert.rejects(checkout(5,'job-search-pass',{ quotedAt: now, sourceGrantId: '999' }), /changed/);
  await pool.query("UPDATE application_credit_grants SET expires_at=now()-interval '1 second' WHERE id=$1",[source.grant]);
  await assert.rejects(checkout(5,'job-search-pass',{ quotedAt: now, sourceGrantId: source.grant, amountCents: quote.amountCents }), /changed/);
  assert.equal(requests.length,count);
  const fresh = await checkout(5,'job-search-pass'); assert.equal(sessions.get(fresh.id)!.amount_total,3499);
});

test('a paid upgrade invalidated by another grant is refunded once and never grants a stale or lower plan', async () => {
  await seed(6,'essential-pass');
  const upgrade = await checkout(6,'job-search-pass');
  await seed(6,'intensive-pass'); paid(upgrade.id);
  const count = refunds.size;
  const results = await Promise.all([fulfillPayment(pool,fake,upgrade.id,'6'),fulfillPayment(pool,fake,upgrade.id,'6')]);
  assert.ok(results.every(result => result.refunded)); assert.equal(refunds.size,count+1);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM billing_purchases WHERE user_id=6')).rows[0].n,2);
  assert.equal((await billingStatus('6')).paid.unlimitedApplications,true);
});

test('zero-cost remainder and discounted purchases do not create recurring or extra charges', async () => {
  const source = await seed(7,'essential-pass',0.5);
  const upgrade = await checkout(7,'job-search-pass');
  assert.equal(sessions.get(upgrade.id)!.amount_total,0); paid(upgrade.id);
  const count = refunds.size;
  const result = await fulfillPayment(pool,fake,upgrade.id,'7');
  assert.equal(result.fulfilled,true); assert.equal(result.expiresAt,source.end); assert.equal(refunds.size,count);
  const discount = await checkout(8,'essential-pass'); paid(discount.id,790);
  await fulfillPayment(pool,fake,discount.id,'8');
  const discountedPass = (await activeBillingPass(pool,'8'))!;
  assert.equal(discountedPass.priceCents,790,'retain the actual payment for audit');
  assert.equal(quoteCheckout('job-search-pass',discountedPass,false).amountCents,1599,'upgrade credits the full existing tier rather than the discounted payment');
});

test('retired top-ups reject new checkout before contacting Stripe but honor an existing paid checkout once', async () => {
  await seed(13,'essential-pass');
  const active = (await activeBillingPass(pool,'13'))!;
  const count = requests.length;
  for (const account of [user(13),user(14)]) {
    await assert.rejects(managedCheckout(pool,fake,account,'application-top-up',false,env),
      (error: unknown) => error instanceof Error && 'status' in error && error.status === 410);
  }
  assert.equal(requests.length,count,'retired purchases cannot create a payment session');
  assert.equal(billingOffers(active,false)['application-top-up'].kind,'blocked');
  assert.equal(billingOffers(null,false)['application-top-up'].kind,'blocked');
  const id = `cs_retired_${randomUUID()}`, intentId = randomUUID();
  const quote = { version:1,planKey:'application-top-up',kind:'topup',quotedAt:now,sourceGrantId:active.grantId,
    target:{priceCents:690,durationDays:0,applications:50,employerSiteApplications:0},
    amountCents:690,expiresAt:active.expiresAt,additionalApplications:50,periodStartedAt:active.periodStartedAt };
  sessions.set(id,{id,mode:'payment',livemode:false,status:'complete',payment_status:'paid',subscription:null,
    metadata:{userId:'13',planKey:'application-top-up',checkoutIntentId:intentId,durationDays:'0'},
    amount_total:690,amount_subtotal:690,currency:'aud',payment_intent:`pi_${id}`,created:Math.floor(now/1000)} as unknown as Stripe.Checkout.Session);
  await pool.query(`INSERT INTO billing_checkout_intents(id,user_id,plan_key,stripe_mode,state,stripe_checkout_session_id,quote,stripe_params,expires_at)
    VALUES($1,13,'application-top-up','test','open',$2,$3,'{}',now()+interval '30 minutes')`,[intentId,id,JSON.stringify(quote)]);
  const before = (await billingStatus('13')).paid.remaining;
  const result = await fulfillPayment(pool,fake,id,'13');
  assert.equal(result.fulfilled,true);assert.equal(result.expiresAt,active.expiresAt);
  assert.equal((await billingStatus('13')).paid.remaining,before+50);
  assert.equal((await fulfillPayment(pool,fake,id,'13')).fulfilled,false);
  assert.equal((await billingStatus('13')).paid.remaining,before+50,'duplicate callbacks cannot duplicate credits');
});

test('zero-paid active passes receive the tier price credit and outdated unpaid upgrade links are replaced', async () => {
  const source = await seed(11,'job-search-pass',15,30,0);
  const quote = quoteCheckout('intensive-pass',await activeBillingPass(pool,'11'),false,now);
  assert.equal(quote.amountCents,3226); assert.equal(quote.expiresAt,source.end);
  const old = await checkout(11,'intensive-pass');
  await pool.query("UPDATE billing_checkout_intents SET quote=quote-'upgradePricingVersion' WHERE stripe_checkout_session_id=$1",[old.id]);
  const corrected = await checkout(11,'intensive-pass', { quotedAt: now });
  assert.notEqual(corrected.id,old.id); assert.equal(sessions.get(old.id)!.status,'expired');
  assert.equal(sessions.get(corrected.id)!.amount_total,3226);
  paid(corrected.id); const result=await fulfillPayment(pool,fake,corrected.id,'11');
  assert.equal(result.amountPaidCents,3226); assert.equal(result.expiresAt,source.end);
});

test('a payment from the old upgrade calculation is refunded rather than accepted at the excessive price', async () => {
  await seed(12,'job-search-pass',15,30,0);
  const old = await checkout(12,'intensive-pass');
  await pool.query("UPDATE billing_checkout_intents SET quote=(quote-'upgradePricingVersion') || '{\"amountCents\":4000}'::jsonb WHERE stripe_checkout_session_id=$1",[old.id]);
  const session=sessions.get(old.id)!; session.amount_total=4000; session.amount_subtotal=4000;
  paid(old.id); const result=await fulfillPayment(pool,fake,old.id,'12');
  assert.equal(result.refunded,true);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM billing_purchases WHERE user_id=12')).rows[0].n,1);
});

test('legacy payments retain their sold duration, but an old duplicate or downgrade link is refunded; another owner cannot fulfill a purchase', async () => {
  const id = `cs_legacy_${randomUUID()}`;
  sessions.set(id, { id, mode: 'payment', subscription: null, livemode: false, status: 'complete', payment_status: 'paid',
    metadata: { userId: '9', planKey: 'job-search-pass' }, amount_total: 2499, amount_subtotal: 2499, currency:'aud', payment_intent:`pi_${id}`, created:Math.floor(now/1000) } as unknown as Stripe.Checkout.Session);
  await assert.rejects(fulfillPayment(pool,fake,id,'10'), /another account/);
  const legacy = await fulfillPayment(pool,fake,id,'9'); assert.equal(legacy.durationDays,60);
  const duplicate = `cs_legacy_${randomUUID()}`;
  sessions.set(duplicate,{ ...sessions.get(id)!,id:duplicate,payment_intent:`pi_${duplicate}`,metadata:{userId:'9',planKey:'essential-pass',durationDays:'30'}});
  assert.equal((await fulfillPayment(pool,fake,duplicate,'9')).refunded,true);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM billing_purchases WHERE user_id=9')).rows[0].n,1);
});

test('daily send limits follow the current highest active pass, expiry and account ownership',async()=>{
  await pool.query("INSERT INTO users(id,email) VALUES(101,'cap-one@fixture.invalid'),(102,'cap-two@fixture.invalid')");
  const active=await seed(101,'job-search-pass');
  await seed(102,'job-search-pass');
  assert.equal(await accountDailyApplicationLimit('101'),50);
  const premium=await seed(101,'intensive-pass');
  assert.equal(await accountDailyApplicationLimit('101'),100);
  assert.equal(await accountDailyApplicationLimit('102'),50,'another owner cannot inherit that premium pass');
  await pool.query("UPDATE application_credit_grants SET expires_at=now()-interval '1 second' WHERE id=$1",[premium.grant]);
  assert.equal(await accountDailyApplicationLimit('101'),50,'expired premium cannot lift Active Search ceiling');
  await pool.query("UPDATE application_credit_grants SET expires_at=now()-interval '1 second' WHERE id=$1",[active.grant]);
  assert.equal(await accountDailyApplicationLimit('101'),100,'an expired pass no longer controls the account');
  assert.equal(planDailyApplicationLimit({hasActiveJobSearchPass:true},true),100,'admin allowance remains independent of a lower pass');
});
test('a personal checkout charges the exact offer once, and access follows confirmed distinct applications', async () => {
  const accountId = '25';
  await pool.query('INSERT INTO personal_renewal_offers(user_id,price_cents,duration_days,minimum_submissions) VALUES ($1,8399,30,300)', [accountId]);
  const available = (await billingStatus(accountId)).personalRenewal!;
  assert.equal(available.status, 'available');
  assert.equal(available.offer.priceCents, 8399);
  assert.equal((await billingStatus('26')).personalRenewal, undefined);
  await assert.rejects(checkout(26, 'intensive-pass', { personalRenewal: true }), /no longer available/);
  await assert.rejects(checkout(25, 'intensive-pass', { personalRenewal: true, amountCents: 1 }), /changed/);
  const [first, same] = await Promise.all([
    checkout(25, 'intensive-pass', { personalRenewal: true }),
    checkout(25, 'intensive-pass', { personalRenewal: true }),
  ]);
  assert.equal(first.id, same.id);
  const params = requests.at(-1)!;
  assert.equal(params.mode, 'payment');
  assert.equal(params.line_items![0].price_data!.unit_amount, 8399);
  assert.equal(params.allow_promotion_codes, false);
  assert.match(params.line_items![0].price_data!.product_data!.description!, /300 confirmed applications/);
  paid(first.id);
  await assert.rejects(fulfillPayment(pool, fake, first.id, '26'), /another account/);
  await assert.rejects(declinePersonalRenewal(pool, () => fake, accountId, 'test'), /processing a payment/);
  const callbacks = await Promise.all([
    fulfillPayment(pool, fake, first.id, accountId), fulfillPayment(pool, fake, first.id, accountId),
  ]);
  assert.equal(callbacks.filter(entry => entry.fulfilled).length, 1);
  assert.equal((await billingStatus(accountId)).personalRenewal?.status, 'active');
  assert.equal((await billingStatus(accountId)).paid.expiresAt, null);

  // Simulate day 31 without touching the machine clock or a live account.
  const start = new Date(Date.now() - 31 * DAY_MS);
  await pool.query('UPDATE application_credit_grants SET created_at=$2 WHERE user_id=$1', [accountId, start]);
  await pool.query(`INSERT INTO applications(user_id,job_id,title,company,url,applied_at,submitted_by_myasis)
    SELECT $1, n::text,'Analyst','Fixture','https://employer.example/job/'||n,$2,true FROM generate_series(1,299) n`,
  [accountId, new Date(start.getTime() + DAY_MS)]);
  const job = { title: 'Analyst', company: 'Fixture', url: 'https://employer.example/job/300', submittedByMyasis: true };
  const finalTime = new Date(Date.now() - 1000);
  await insertApplicationRow(accountId, { ...job, jobId: 'historic', url:'https://employer.example/job/old', appliedAt: new Date(start.getTime()-1) });
  await insertApplicationRow(accountId, { ...job, jobId: 'historic-crosspost', platform: 'indeed', url:'https://employer.example/job/old' });
  await insertApplicationRow(accountId, { ...job, jobId: 'crosspost', platform: 'indeed', applicationUrl: 'https://employer.example/job/1' });
  await insertApplicationRow(accountId, { ...job, jobId: 'uncertain', url:'https://employer.example/job/uncertain', confirmationStatus: 'unconfirmed' });
  const extended = await billingStatus(accountId);
  assert.equal(extended.personalRenewal?.status, 'extended');
  assert.equal(extended.personalRenewal.status === 'extended' && extended.personalRenewal.confirmedCount, 299);
  assert.equal(extended.paid.hasActiveIntensivePass, true);

  await insertApplicationRow(accountId, { ...job, jobId: 'final', url:'https://employer.example/job/final', appliedAt:finalTime });
  const ended = await billingStatus(accountId);
  assert.equal(ended.paid.hasActiveIntensivePass, false);
  assert.equal(ended.personalRenewal, undefined);
  assert.equal((await pool.query('SELECT expires_at FROM application_credit_grants WHERE user_id=$1', [accountId])).rows[0].expires_at.toISOString(), finalTime.toISOString());
  await markApplicationUnconfirmed(accountId, 'seek', 'final', 'Fixture correction');
  assert.equal((await billingStatus(accountId)).personalRenewal?.status, 'extended');
});

test('a declined renewal is permanently hidden, and its unpaid checkout is invalidated', async () => {
  await pool.query('INSERT INTO personal_renewal_offers(user_id,price_cents,duration_days,minimum_submissions) VALUES (27,8399,30,300)');
  const open = await checkout(27, 'intensive-pass', { personalRenewal: true });
  await assert.rejects(declinePersonalRenewal(pool, () => fake, '26', 'test'), /no available/);
  assert.equal((await billingStatus('27')).personalRenewal?.status, 'available');
  await Promise.all([
    declinePersonalRenewal(pool, () => fake, '27', 'test'),
    declinePersonalRenewal(pool, () => fake, '27', 'test'),
  ]);
  assert.equal(sessions.get(open.id)?.status, 'expired');
  assert.equal((await billingStatus('27')).personalRenewal, undefined);
  await assert.rejects(checkout(27, 'intensive-pass', { personalRenewal: true }), /no longer available/);
  const standard = await checkout(27, 'intensive-pass');
  assert.equal(sessions.get(standard.id)?.amount_total, 9950);
});

test('a paid callback for a different amount cannot activate the promotion', async () => {
  await pool.query('INSERT INTO personal_renewal_offers(user_id,price_cents,duration_days,minimum_submissions) VALUES (29,8399,30,300)');
  const open = await checkout(29, 'intensive-pass', { personalRenewal: true });
  paid(open.id, 8300);
  const result = await fulfillPayment(pool, fake, open.id, '29');
  assert.equal(result.refunded, true);
  assert.equal(result.fulfilled, false);
  assert.equal((await billingStatus('29')).personalRenewal?.status, 'available');
});

test('an expired offer is hidden and a timely signed payment confirmation can arrive after expiry', async t => {
  const keys = ['STRIPE_MODE', 'STRIPE_TEST_SECRET_KEY', 'STRIPE_TEST_WEBHOOK_SECRET'] as const;
  const before = keys.map(key => process.env[key]);
  t.after(() => keys.forEach((key, index) => {
    if (before[index] === undefined) delete process.env[key]; else process.env[key] = before[index];
  }));
  const secret = 'whsec_renewal_fixture';
  process.env.STRIPE_MODE = 'test';
  process.env.STRIPE_TEST_SECRET_KEY = 'sk_test_renewal_fixture';
  process.env.STRIPE_TEST_WEBHOOK_SECRET = secret;
  const stripe = new Stripe('sk_test_renewal_fixture');
  t.mock.method(Object.getPrototypeOf(stripe.checkout.sessions), 'retrieve', fake.checkout.sessions.retrieve);
  t.mock.method(Object.getPrototypeOf(stripe.refunds), 'create', fake.refunds.create);
  const deliver = (id: string, completedAt: number) => {
    const payload = JSON.stringify({ id: 'evt_' + id, object: 'event', type: 'checkout.session.completed',
      created: completedAt / 1000, data: { object: sessions.get(id) } });
    const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret });
    return handleStripeWebhook(Buffer.from(payload), signature);
  };
  const deadline = Math.ceil(Date.now() / 1000) * 1000 + 2000;
  await pool.query(`INSERT INTO personal_renewal_offers(user_id,price_cents,duration_days,minimum_submissions,redeem_before)
    VALUES (28,8399,30,300,$1),(30,8399,30,300,$1)`, [new Date(deadline)]);
  assert.equal((await billingStatus('28')).personalRenewal?.offer.redeemBefore, new Date(deadline).toISOString());
  const timely = await checkout(28, 'intensive-pass', { personalRenewal: true });
  const late = await checkout(30, 'intensive-pass', { personalRenewal: true });
  await new Promise<void>(resolve => setTimeout(resolve, Math.max(1, deadline - Date.now() + 20)));
  assert.equal((await billingStatus('28')).personalRenewal, undefined);
  await assert.rejects(checkout(28, 'intensive-pass', { personalRenewal: true }), /no longer available/);

  paid(timely.id);
  await assert.rejects(fulfillPayment(pool, fake, timely.id, '28'), /Waiting for Stripe/);
  assert.equal((await pool.query(`SELECT state FROM billing_checkout_intents WHERE stripe_checkout_session_id=$1`, [timely.id])).rows[0].state, 'open');
  await deliver(timely.id, deadline - 1000);
  assert.equal((await billingStatus('28')).personalRenewal?.status, 'active');
  assert.equal((await billingStatus('28')).paid.expiresAt, null);

  paid(late.id);
  await deliver(late.id, deadline);
  assert.equal((await billingStatus('30')).paid.hasActivePass, false);
  assert.equal((await billingStatus('30')).personalRenewal, undefined);
  assert.equal((await fulfillPayment(pool, fake, late.id, '30')).refunded, true);
});
