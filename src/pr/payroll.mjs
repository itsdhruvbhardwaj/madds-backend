import {fail,field} from '../shared/http.mjs';

export const preferenceSchema=`CREATE TABLE IF NOT EXISTS salary_preferences(
 claim_id TEXT PRIMARY KEY REFERENCES salary_claims(claim_id) ON DELETE CASCADE,
 preference TEXT NOT NULL CHECK(preference IN ('UPI','Cash')),qr TEXT)`;

export const paymentSchema=`CREATE TABLE IF NOT EXISTS salary_payments(
 claim_id TEXT PRIMARY KEY REFERENCES salary_claims(claim_id),
 paid_on TEXT NOT NULL,method TEXT NOT NULL,reference TEXT NOT NULL UNIQUE,
 recorded_by INTEGER NOT NULL REFERENCES users(id),recorded_at TEXT NOT NULL)`;

function claimsOpenThisMonth(today){
 return Number(today.slice(-2))>=2;
}
export function lastClosed(today){
 const shift=claimsOpenThisMonth(today)?1:2;
 return new Date(Date.UTC(+today.slice(0,4),+today.slice(5,7)-1-shift,1)).toISOString().slice(0,7);
}
export function workMonth(created,today){
 const ms=Date.parse(created.replace(' ','T')+'Z');
 if(!Number.isFinite(ms))fail('Check the submission date before approval.',409);
 const submitted=new Date(ms+19800000).toISOString().slice(0,7);
 return submitted>lastClosed(today)&&submitted<=today.slice(0,7)?submitted:today.slice(0,7);
}

export async function payrollRows(db){
 // Claimed amounts are frozen snapshots, including historical claims.
 return db.all(`WITH periods AS (
 SELECT member,month FROM salary_months WHERE paise>0
 UNION SELECT member,month FROM salary_claim_months)
 SELECT u.id AS member,u.name,u.email,u.archived_at,u.active,p.month,
 COALESCE(m.approved,s.approved) AS approved,COALESCE(m.paise,s.paise) AS paise,
 m.claim_id,c.status,c.claimed_on
 FROM periods p JOIN users u ON u.id=p.member
 LEFT JOIN salary_months s ON s.member=p.member AND s.month=p.month
 LEFT JOIN salary_claim_months m ON m.member=p.member AND m.month=p.month
 LEFT JOIN salary_claims c ON c.claim_id=m.claim_id
 ORDER BY p.month DESC,u.name,u.id`);
}
export async function projectEarnings(db,member){
 return db.all(`WITH work AS (
 SELECT s.approved_month AS month,t.campaign,250 AS amount FROM submissions s
 JOIN tasks t ON t.id=s.task WHERE t.member=? AND s.status='Approved'
 UNION ALL
 SELECT s.approved_month,t.campaign,COALESCE(s.awarded_paise,250)
 FROM engagement_submissions s JOIN engagement_tasks t ON t.id=s.task
 WHERE t.member=? AND s.status='Approved')
 SELECT w.month,c.title,COUNT(*) AS approved,SUM(w.amount) AS paise
 FROM work w JOIN campaigns c ON c.id=w.campaign
 GROUP BY w.month,c.id,c.title ORDER BY w.month DESC,c.title`,member,member);
}

export async function recordPayments(db,notices,admin,items,today){
 if(!Array.isArray(items)||!items.length||items.length>200)fail('Choose 1–200 confirmed payments.');
 for(const item of items){
  const id=field(item?.id,'Claim ID',100);
  const reference=field(item.reference,'Transaction reference',80).toUpperCase();
  if(!/^[A-Z0-9][A-Z0-9._/-]{3,79}$/.test(reference))fail('Enter a unique transaction or receipt reference.');
  if(!['Bank transfer','UPI','Cash','Other'].includes(item.method))fail('Choose a payment method.');
  const claim=await db.get(`SELECT c.member,c.claimed_on,c.status,SUM(m.paise) AS total
   FROM salary_claims c JOIN salary_claim_months m ON m.claim_id=c.claim_id
   WHERE c.claim_id=? GROUP BY c.member,c.claimed_on,c.status`,id);
  if(!Number.isSafeInteger(item.paise)||item.paise<1||!claim||claim.status!=='In progress'||Number(claim.total)!==item.paise)fail('Claim unavailable or amount changed. Refresh payroll.',409);
  const preference=await db.get('SELECT preference FROM salary_preferences WHERE claim_id=?',id);
  if(preference&&preference.preference!==item.method)fail('Payment method must match the claim preference.',409);
  const date=item.date;
  if(typeof date!=='string'||!/^\d{4}-\d\d-\d\d$/.test(date)||!Number.isFinite(Date.parse(date))||
   new Date(date).toISOString().slice(0,10)!==date||date<claim.claimed_on||date>today)fail('Choose a payment date from the claim date through today.');
  const receipt=await db.run('INSERT INTO salary_payments(claim_id,paid_on,method,reference,recorded_by,recorded_at) VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING',
   id,date,item.method,reference,admin.id,new Date().toISOString());
  if(!receipt.changes)fail('Payment or reference already recorded.',409);
  const updated=await db.run("UPDATE salary_claims SET status='Paid' WHERE claim_id=? AND status='In progress'",id);
  if(!updated.changes)fail('Claim already settled.',409);
  await db.run('UPDATE salary_preferences SET qr=NULL WHERE claim_id=?',id);
  await notices.enqueue(claim.member,'salary','Salary paid','Your payment was recorded. See Salary for the transaction reference.',{destination:'salary'});
 }
}

export async function claimsPaused(db){
 return Boolean(await db.get("SELECT name FROM studio_settings WHERE name='salary_claims_paused'"));
}

export async function remind(db,notices,today,member=null,period=null){
 if(await claimsPaused(db)){
  if(member!==null)fail('Salary claims are paused.',409);
  return;
 }
 const closed=lastClosed(today);
 if(member===null&&!claimsOpenThisMonth(today))return;
 const rows=await db.all(`SELECT s.member,s.month FROM salary_months s JOIN users u ON u.id=s.member
 LEFT JOIN salary_claim_months m ON m.member=s.member AND m.month=s.month
 WHERE u.active=1 AND u.archived_at IS NULL AND s.paise>0 AND s.month<=? AND m.claim_id IS NULL`+
 (member===null?' AND s.month=?':' AND s.member=? AND s.month=?'),closed,...(member===null?[closed]:[member,period]));
 if(member!==null&&!rows.length)fail('This salary is no longer available to claim.',409);
 for(const row of rows){
  const opened=member===null&&await db.get('SELECT id FROM pr_notifications WHERE batch=? AND member=?','salary-open-'+row.month,row.member);
  const opening=member===null&&!opened;
  if(opened&&today.slice(-2)<'06')continue;
  const batch='salary-'+(opening?'open':member===null?'reminder':'manual-'+today)+'-'+row.month;
  if(await db.get('SELECT id FROM pr_notifications WHERE batch=? AND member=?',batch,row.member)){
   if(member!==null)fail('Already reminded today.',409);
   continue;
  }
  await notices.enqueue(row.member,'salary',opening?'Salary available':'Salary claim reminder',
   'Claim your '+row.month+' earnings in Salary.',{batch,destination:'salary'});
 }
}
