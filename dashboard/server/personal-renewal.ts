import type { Pool, PoolClient } from 'pg';
import { applicationFormKey, applicationKeys } from '../../seek-bot/src/application-identity.js';
import type { JobListing } from '../../seek-bot/src/types.js';
import { renewalAccess, type PersonalRenewal, type RenewalApplication, type RenewalOffer } from '../src/renewal-offer.js';

type Db = Pick<PoolClient, 'query'>;
type RenewalTerms = Omit<RenewalOffer, 'redeemBefore'> & { redeem_before: Date | null };
function renewalTerms({ priceCents, durationDays, minimumSubmissions, redeem_before }: RenewalTerms): RenewalOffer {
  return { priceCents, durationDays, minimumSubmissions, ...(redeem_before && { redeemBefore: redeem_before.toISOString() }) };
}

export async function unredeemedRenewal(db: Db, userId: string, forPayment = false): Promise<RenewalOffer | undefined> {
  const row = (await db.query<RenewalTerms>(`SELECT price_cents AS "priceCents", duration_days AS "durationDays",
    minimum_submissions AS "minimumSubmissions", redeem_before FROM personal_renewal_offers
    WHERE user_id=$1 AND declined_at IS NULL AND purchase_id IS NULL
    ${forPayment ? 'FOR UPDATE' : 'AND (redeem_before IS NULL OR redeem_before > now())'}`, [userId])).rows[0];
  return row && renewalTerms(row);
}

export async function personalRenewal(db: Db, userId: string): Promise<PersonalRenewal | undefined> {
  const row = (await db.query<RenewalTerms & { starts_at: Date | null; expires_at: Date | null; confirmed_count: number }>(
    `SELECT o.price_cents AS "priceCents", o.duration_days AS "durationDays", o.minimum_submissions AS "minimumSubmissions",
        g.created_at AS starts_at, g.expires_at, o.confirmed_count, o.redeem_before
      FROM personal_renewal_offers o LEFT JOIN application_credit_grants g ON g.purchase_id=o.purchase_id
      WHERE o.user_id=$1 AND declined_at IS NULL
      AND ((o.purchase_id IS NULL AND (o.redeem_before IS NULL OR o.redeem_before>now()))
        OR (g.id IS NOT NULL AND (g.expires_at IS NULL OR g.expires_at>now())))`, [userId])).rows[0];
  if (!row) return;
  const offer = renewalTerms(row);
  if (!row.starts_at) return { accountId: userId, status: 'available', offer };
  const extended = Date.now() >= row.starts_at.getTime() + offer.durationDays * 86_400_000;
  return { accountId: userId, status: extended ? 'extended' : 'active', offer, confirmedCount: row.confirmed_count,
    startsAt: row.starts_at.toISOString(), expiresAt: row.expires_at?.toISOString() ?? null };
}

type Application = Pick<JobListing, 'id' | 'platform' | 'title' | 'company' | 'location' | 'url' | 'applicationUrl'>
  & { applied_at: Date; submitted_at: Date; confirmed: boolean };

/** Group aliases transitively when several boards point to the same vacancy. */
function identifyApplications(rows: Application[], startsAt: number): RenewalApplication[] {
  const parents = new Map<string, string>();
  function root(key: string): string {
    while (parents.has(key)) key = parents.get(key)!;
    return key;
  }
  const grouped = rows.map(row => {
    const [listing, ...aliases] = applicationKeys(row);
    const original = applicationFormKey(row, row.url);
    if (original) aliases.push(original);
    for (const alias of aliases) {
      const other = root(alias), current = root(listing);
      if (other !== current) parents.set(other, current);
    }
    return { row, listing };
  });
  const previousVacancies = new Set(grouped
    .filter(({ row }) => row.submitted_at.getTime() < startsAt)
    .map(({ listing }) => root(listing)));
  return grouped.flatMap(({ row, listing }) => {
    const at = row.applied_at.getTime();
    const vacancyKey = root(listing);
    return row.confirmed && !previousVacancies.has(vacancyKey)
      ? [{ vacancyKey, submittedAt: row.submitted_at.getTime(), confirmedAt: at, outcome: 'confirmed' }] : [];
  });
}

/** The grant is the entitlement source. Keep it synchronized at the same
 * commit as changes to confirmed applications, including corrections. */
export async function refreshRenewalProgress(client: PoolClient, userId: string): Promise<void> {
  const state = (await client.query<RenewalOffer & { grant_id: string; starts_at: Date }>(
    `SELECT o.price_cents AS "priceCents", o.duration_days AS "durationDays", o.minimum_submissions AS "minimumSubmissions",
      g.id::text AS grant_id, g.created_at AS starts_at
      FROM personal_renewal_offers o JOIN application_credit_grants g ON g.purchase_id=o.purchase_id
      WHERE o.user_id=$1 AND g.expires_at IS NOT DISTINCT FROM o.managed_expires_at FOR UPDATE OF g,o`, [userId])).rows[0];
  // An explicit operator decision to end access is preserved.
  if (!state) return;
  const rows = (await client.query<Application>(`SELECT a.job_id AS id, a.platform, a.title, a.company, a.location, a.url,
      a.application_url AS "applicationUrl", a.applied_at,
      LEAST(a.applied_at, (SELECT s.send_attempt_at FROM application_email_sends s
        WHERE s.user_id=a.user_id AND s.job_key=a.platform||':'||a.job_id AND s.status='sent' LIMIT 1)) AS submitted_at,
      a.submitted_by_myasis AND a.confirmation_status IS NULL AS confirmed
    FROM applications a WHERE a.user_id=$1 ORDER BY a.applied_at,a.id`, [userId])).rows;
  const start = state.starts_at.getTime();
  const result = renewalAccess(state, start, Date.now(), identifyApplications(rows, start));
  const expiry = result.expiresAt === null ? null : new Date(result.expiresAt);
  await client.query('UPDATE personal_renewal_offers SET confirmed_count=$2,managed_expires_at=$3 WHERE user_id=$1',
    [userId, result.confirmedCount, expiry]);
  await client.query('UPDATE application_credit_grants SET expires_at=$2 WHERE id=$1 AND expires_at IS DISTINCT FROM $2',
    [state.grant_id, expiry]);
}

export async function lockRenewalProgress(client: PoolClient, userId: string): Promise<boolean> {
  const offer = (await client.query('SELECT 1 FROM personal_renewal_offers WHERE user_id=$1 AND declined_at IS NULL', [userId])).rowCount;
  if (offer) await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [userId]);
  return Boolean(offer);
}

/** Preserve the ordinary application's single query when no offer is assigned. */
export async function renewalApplicationWrite<T>(pool: Pool, userId: string, write: (db: Db) => Promise<T>): Promise<T> {
  const assigned = await pool.query('SELECT 1 FROM personal_renewal_offers WHERE user_id=$1 AND declined_at IS NULL', [userId]);
  if (!assigned.rowCount) return write(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [userId]);
    const result = await write(client);
    if (result) await refreshRenewalProgress(client, userId);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}
