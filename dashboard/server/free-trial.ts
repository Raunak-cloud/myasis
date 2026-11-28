import type { PoolClient } from 'pg';
import {getPool,one,query} from './db/index.js';
import {readSiteState,type SeekState} from './seek-state.js';
import {FREE_APPLICATIONS,PASS_PLAN_KEYS} from '../src/pricing.js';
import {SEEK_CONNECTION_APPLICATIONS,type FreeTrialOffer} from '../src/free-trial.js';

export function verifiedSeekConnection(state:SeekState|null):boolean {
  return state?.signedIn===true && state.source==='run' && Boolean(state.account?.trim());
}

/** Only an observed owner-profile SEEK session earns the once-per-account reward.
 * Disconnecting never revokes earned credits and reconnecting never adds more. */
export async function freeTrialOffer(userId:string):Promise<FreeTrialOffer|undefined> {
  const trial=await one<{seek_connected_at:Date|null}>('SELECT seek_connected_at FROM new_user_trials WHERE user_id=$1',[userId]);
  if(!trial)return;
  if(!trial.seek_connected_at){
    const state=readSiteState(userId,'seek');
    if(verifiedSeekConnection(state)){
      const rows=await query(`UPDATE new_user_trials SET seek_connected_at=now(),seek_account=$2 WHERE user_id=$1 AND seek_connected_at IS NULL RETURNING user_id`,[userId,state!.account!.trim()]);
      // Another verification can have awarded the same grant concurrently.
      if(rows.length || (await one<{seek_connected_at:Date|null}>('SELECT seek_connected_at FROM new_user_trials WHERE user_id=$1',[userId]))?.seek_connected_at)trial.seek_connected_at=new Date();
    }
  }
  return {employerSites:true,seekBonusApplications:SEEK_CONNECTION_APPLICATIONS,seekBonusAwarded:Boolean(trial.seek_connected_at)};
}

/** Once a paid pass has ended, unused welcome credits cannot be used again. */
export async function hasExpiredApplicationPass(userId: string, db: Pick<PoolClient, 'query'> = getPool()): Promise<boolean> {
  const { rows } = await db.query<{ expired: boolean }>(`
    SELECT EXISTS (
      SELECT 1 FROM application_credit_grants g
      JOIN billing_purchases p ON p.id=g.purchase_id AND p.user_id=g.user_id
      WHERE g.user_id=$1 AND p.plan_key=ANY($2::text[]) AND g.expires_at<=now()
    ) AS expired`, [userId, [...PASS_PLAN_KEYS]]);
  return rows[0].expired;
}

export function freeApplicationAllowance(seekBonusAwarded: boolean, hasExpiredPass: boolean): number {
  return hasExpiredPass ? 0 : FREE_APPLICATIONS + (seekBonusAwarded ? SEEK_CONNECTION_APPLICATIONS : 0);
}
