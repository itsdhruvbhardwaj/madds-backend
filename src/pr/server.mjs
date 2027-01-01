import {reportSchema,salaryReport} from './salary-reports.mjs';
import {accessSchema,accessControl,permitted,restrictState} from './admin-access.mjs';
import sharp from 'sharp';
import {preferenceSchema,paymentSchema,workMonth,lastClosed,payrollRows,projectEarnings,recordPayments,remind,claimsPaused} from './payroll.mjs';
import {fail,field,emailField,googleIdentity,body,json,firebase,configured} from '../shared/http.mjs';
import {openDatabase} from '../shared/database.mjs';
import {allowedOrigin} from '../shared/origin.mjs';
import { uploadProof,destroyProof,optimizedProof } from './proof-storage.mjs';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { financeSchema, projectFinance, recordTransaction, voidTransaction } from './finance.mjs';
import { imageJob,prepareImage } from './proof-image.mjs';
import { scanEnabled, scanProof } from './proof-scan.mjs';
import { accountKey, commentOptions, commentIdentity, commentLimit, checkLimitChange } from './comment-accounts.mjs';
import { readProfile, saveProfile, memberTaskStats } from './member-profile.mjs';
import { mailSchema, mailHistory, sendTeamMail } from './team-mail.mjs';
import { archiveMember, restoreMember, cleanRemovedMembers, deleteMember } from './member-removal.mjs';
import { notifications } from './notifications.mjs';
import {correctionDeadline,correctionOpen,expireCorrections,taskWindowEnd,teamTaskSummaries} from './task-corrections.mjs';

const port = Number(process.env.PORT || process.env.PR_PORT || 5200);
import {hosted,readOnly,migrate,verificationOnly} from '../shared/mode.mjs';
let ready=false;
const started=Date.now();
function startup(stage){
 console.log('[startup] '+stage+' ('+(Date.now()-started)+'ms)');
}
// Bound simultaneous large multipart buffers and decoded images on small instances.
let largeUploads=0,proofRequests=0;
const server=createServer((req,res)=>{
 if(ready){
  if(verificationOnly(req,res,'pr'))return;
  if(req.method==='POST'&&(req.headers['content-type']?.startsWith('multipart/form-data')||/^\/api\/(submitEngagement|editEngagement)(?:\?|$)/.test(req.url))){
   const large=!(Number(req.headers['content-length'])<=3*1024*1024);
   if(proofRequests>=4||(large&&largeUploads>=2)){
    req.resume();
    console.warn('[proof-image] busy');
    return json(res,429,{error:'Screenshot uploads are busy. Please retry shortly.'});
   }
   proofRequests++;
   if(large)largeUploads++;
   return handleRequest(req,res).finally(()=>{proofRequests--;if(large)largeUploads--;});
  }
  return handleRequest(req,res);
 }
 res.writeHead(503,{'Content-Type':'application/json','Cache-Control':'no-store','Retry-After':'5'});
 res.end('{"ok":false,"error":"Service starting"}');
});
await new Promise((resolve,reject)=>{
 server.once('error',reject);
 server.listen(port,hosted?'0.0.0.0':'127.0.0.1',()=>{
  server.off('error',reject);
  startup('Listening on '+server.address().port+'; opening database');
  resolve();
 });
});
const db = await openDatabase();
startup('Initializing schema');
const {get,all,run} = db;
const schema = `
 CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, password TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS campaigns(id INTEGER PRIMARY KEY, client TEXT NOT NULL, title TEXT NOT NULL, brief TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS link_drafts(member INTEGER NOT NULL REFERENCES users(id), campaign INTEGER NOT NULL REFERENCES campaigns(id), contents TEXT NOT NULL, PRIMARY KEY(member,campaign));
 CREATE TABLE IF NOT EXISTS project_members(campaign INTEGER NOT NULL REFERENCES campaigns(id), member INTEGER NOT NULL REFERENCES users(id), PRIMARY KEY(campaign,member));
 CREATE TABLE IF NOT EXISTS team_groups(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
 CREATE TABLE IF NOT EXISTS team_group_members(group_id INTEGER NOT NULL REFERENCES team_groups(id), member INTEGER NOT NULL REFERENCES users(id), PRIMARY KEY(group_id,member));
 CREATE TABLE IF NOT EXISTS workspace_revision(slot INTEGER PRIMARY KEY, version INTEGER NOT NULL);
 INSERT INTO workspace_revision(slot,version) VALUES(1,0) ON CONFLICT DO NOTHING;
 CREATE TABLE IF NOT EXISTS studio_settings(name TEXT PRIMARY KEY);
 CREATE TABLE IF NOT EXISTS monthly_targets(campaign INTEGER NOT NULL REFERENCES campaigns(id), month TEXT NOT NULL, target INTEGER NOT NULL CHECK(target>0), PRIMARY KEY(campaign,month));
 CREATE TABLE IF NOT EXISTS portal_limits(campaign INTEGER NOT NULL REFERENCES campaigns(id), portal TEXT NOT NULL, daily_limit INTEGER NOT NULL CHECK(daily_limit BETWEEN 1 AND 1000), PRIMARY KEY(campaign,portal));
 CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY, campaign INTEGER NOT NULL REFERENCES campaigns(id), member INTEGER NOT NULL REFERENCES users(id), title TEXT NOT NULL, portal TEXT NOT NULL, due TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'Assigned');
 CREATE TABLE IF NOT EXISTS submissions(id INTEGER PRIMARY KEY, task INTEGER NOT NULL REFERENCES tasks(id), link TEXT NOT NULL, canonical TEXT NOT NULL, summary TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'Submitted', feedback TEXT NOT NULL DEFAULT '', created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
 CREATE INDEX IF NOT EXISTS submissions_canonical ON submissions(canonical);
 CREATE TABLE IF NOT EXISTS engagement_tasks(id INTEGER PRIMARY KEY, campaign INTEGER NOT NULL REFERENCES campaigns(id), task_key TEXT NOT NULL, member INTEGER NOT NULL REFERENCES users(id), title TEXT NOT NULL, portal TEXT NOT NULL, target_url TEXT NOT NULL, due TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'Assigned', created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
 CREATE INDEX IF NOT EXISTS engagement_tasks_group ON engagement_tasks(task_key);
 CREATE TABLE IF NOT EXISTS engagement_submissions(id INTEGER PRIMARY KEY, task INTEGER NOT NULL REFERENCES engagement_tasks(id), format TEXT NOT NULL, evidence TEXT NOT NULL, evidence_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'Submitted', feedback TEXT NOT NULL DEFAULT '', created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
 CREATE INDEX IF NOT EXISTS engagement_evidence_hash ON engagement_submissions(evidence_hash);
 CREATE TABLE IF NOT EXISTS salary_claims(claim_id TEXT PRIMARY KEY,member INTEGER NOT NULL REFERENCES users(id),claimed_on TEXT NOT NULL,status TEXT NOT NULL,bank TEXT NOT NULL,holder TEXT NOT NULL,account_number TEXT NOT NULL,ifsc TEXT NOT NULL,branch TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS salary_claim_months(member INTEGER NOT NULL REFERENCES users(id),month TEXT NOT NULL,claim_id TEXT NOT NULL REFERENCES salary_claims(claim_id),approved INTEGER NOT NULL,paise INTEGER NOT NULL,PRIMARY KEY(member,month));
 CREATE TABLE IF NOT EXISTS oauth_sessions(token TEXT PRIMARY KEY, "user" INTEGER NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);

`;
if(migrate){
await db.transaction(async ()=>{
 await db.exec(db.postgres ? schema
  .replaceAll('id INTEGER PRIMARY KEY','id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY')
  .replace('expires INTEGER','expires BIGINT')
  .replaceAll('DEFAULT CURRENT_TIMESTAMP',"DEFAULT to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS')") : schema);
 await db.exec(mailSchema);
 await db.exec(financeSchema);
 await db.exec(paymentSchema);
 await db.exec(preferenceSchema);
});

// Account identity is the user ID, email and Google UID. Older installs also indexed display names.
if(db.postgres){
 await db.transaction(()=>db.exec('ALTER TABLE users DROP CONSTRAINT IF EXISTS users_name_key'));
}else{
 const {sql}=await get("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'");
 const updated=sql.replace(/\bname\s+TEXT\s+NOT\s+NULL\s+UNIQUE\b/i,'name TEXT NOT NULL');
 if(updated!==sql){
  // SQLite inline UNIQUE constraints require a table rebuild. Keep IDs and dependent rows.
  await db.exec('PRAGMA foreign_keys=OFF');
  try{
   await db.transaction(async()=>{
    const objects=await all("SELECT sql FROM sqlite_master WHERE tbl_name='users' AND type IN ('index','trigger') AND sql IS NOT NULL");
    await db.exec(updated.replace(/^CREATE TABLE users\b/i,'CREATE TABLE users_rebuilt'));
    await db.exec('INSERT INTO users_rebuilt SELECT * FROM users; DROP TABLE users; ALTER TABLE users_rebuilt RENAME TO users');
    for(const object of objects)await db.exec(object.sql);
    if(await get('PRAGMA foreign_key_check'))throw new Error('Invalid reference during account migration');
   });
  }finally{await db.exec('PRAGMA foreign_keys=ON');}
 }
}

}
const portals = {
 Medium: ['medium.com'], Quora: ['quora.com','qr.ae'], 'X / Twitter': ['x.com','twitter.com'],
 Reddit: ['reddit.com','redd.it'], Pinterest: ['pinterest.com','pin.it'],
 Instagram: ['instagram.com'], YouTube: ['youtube.com','youtu.be'],
 Careers360: ['careers360.com'], Shiksha: ['shiksha.com'],
 CollegeDekho: ['collegedekho.com'], LinkedIn: ['linkedin.com'], Other: [],
};
const selectablePortals=Object.keys(portals).filter(name=>!['Other','Careers360','CollegeDekho'].includes(name));
const admins = new Set((process.env.PR_ADMIN_EMAILS ?? '').split(',').map(email=>email.trim().toLowerCase()).filter(Boolean));
const ownerEmail=process.env.PR_OWNER_EMAIL?.trim().toLowerCase()||(admins.size===1?[...admins][0]:null);
const acl=accessControl(db,admins,ownerEmail);
startup('Validating configuration');
const deployedOrigin = process.env.PR_ORIGIN || (hosted ? process.env.RENDER_EXTERNAL_URL : 'http://127.0.0.1:5190');
const temporaryPreview = hosted && process.env.PR_TEMPORARY_PREVIEW === 'true' && !process.env.PR_DATA_DIR && !db.postgres;
if (hosted && (!deployedOrigin || (!temporaryPreview && !process.env.PR_DATA_DIR && !db.postgres) || !configured || !admins.size)) {
 throw new Error('Hosted deployment requires a public origin, database configuration, Firebase configuration and an admin email.');
}
const origin = deployedOrigin ? new URL(deployedOrigin).origin : 'http://127.0.0.1:'+port;
const sessionHash = token=>createHash('sha256').update(token).digest('hex');
const cookieFlags = '; HttpOnly; SameSite=Strict; Path=/' + (origin.startsWith('https:') ? '; Secure' : '');
if(migrate){
await db.transaction(async ()=>{
 async function ensureColumns(table,definitions){
  const columns=db.postgres
   ? await all('SELECT column_name AS name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=?',table)
   : await all('PRAGMA table_info('+table+')');
  for(const [name,type] of Object.entries(definitions)){
   if(!columns.some(column=>column.name===name))await db.exec('ALTER TABLE '+table+' ADD COLUMN '+name+' '+type);
  }
 }
 await ensureColumns('oauth_sessions',{absolute_expiry:'BIGINT'});
 await ensureColumns('project_members',{platforms:'TEXT',allocation:'INTEGER',joined_on:'TEXT'});
 await ensureColumns('tasks',{assigned_on:'TEXT',urgent_deadline:'TEXT',expires_at:'TEXT'});
 await ensureColumns('engagement_tasks',{assigned_comments:'TEXT',task_state:"TEXT NOT NULL DEFAULT 'Active'",expires_at:'TEXT',instructions:"TEXT NOT NULL DEFAULT ''",comments_per_id:'INTEGER NOT NULL DEFAULT 1',deleted:'INTEGER NOT NULL DEFAULT 0',submission_limit:'INTEGER',submission_mode:"TEXT NOT NULL DEFAULT 'legacy'",urgent_deadline:'TEXT',start_date:'TEXT',end_date:'TEXT',pay_paise:'INTEGER'});
 await run("UPDATE engagement_tasks SET start_date=substr(created,1,10) WHERE start_date IS NULL");
 await run("UPDATE engagement_tasks SET end_date=due WHERE end_date IS NULL");
 await run(`UPDATE engagement_tasks SET submission_limit=CASE
  WHEN (SELECT COUNT(*) FROM engagement_submissions s WHERE s.task=engagement_tasks.id)>COALESCE((SELECT daily_limit FROM portal_limits p WHERE p.campaign=engagement_tasks.campaign AND p.portal=engagement_tasks.portal),1)
  THEN (SELECT COUNT(*) FROM engagement_submissions s WHERE s.task=engagement_tasks.id)
  ELSE COALESCE((SELECT daily_limit FROM portal_limits p WHERE p.campaign=engagement_tasks.campaign AND p.portal=engagement_tasks.portal),1) END WHERE submission_limit IS NULL`);
 await ensureColumns('engagement_submissions',{assigned_comment:'TEXT',ai_scan:'TEXT',ocr_review:'TEXT',comment_text:'TEXT',username:'TEXT',account_key:'TEXT',link:'TEXT',cloud_id:'TEXT',image_hash:'TEXT',approved_month:'TEXT',awarded_paise:'INTEGER',correction_until:'BIGINT'});
 await db.exec('CREATE INDEX IF NOT EXISTS comment_usage ON engagement_submissions(task,account_key)');
 await db.exec('CREATE INDEX IF NOT EXISTS proof_cloud_id ON engagement_submissions(cloud_id) WHERE cloud_id IS NOT NULL');
 await ensureColumns('submissions',{approved_month:'TEXT',correction_until:'BIGINT'});
 await db.exec("CREATE INDEX IF NOT EXISTS submissions_correction_deadline ON submissions(correction_until) WHERE status='Changes requested'");
 await db.exec("CREATE INDEX IF NOT EXISTS engagement_correction_deadline ON engagement_submissions(correction_until) WHERE status='Changes requested'");
 await db.exec('CREATE INDEX IF NOT EXISTS submissions_created ON submissions(created)');
 await db.exec('CREATE INDEX IF NOT EXISTS engagement_submissions_created ON engagement_submissions(created)');
 await db.exec('CREATE TABLE IF NOT EXISTS proof_cleanup(public_id TEXT PRIMARY KEY)');
 await ensureColumns('users',{mobile:'TEXT',social_accounts:'TEXT',monthly_capacity:'INTEGER NOT NULL DEFAULT 800',daily_capacity:'INTEGER',email:'TEXT',firebase_uid:'TEXT',active:'INTEGER NOT NULL DEFAULT 1',archived_at:'TEXT'});
 await ensureColumns('campaigns',{stopped:'INTEGER NOT NULL DEFAULT 0',start_date:'TEXT',end_date:'TEXT',duration_target:'INTEGER',working_days:'INTEGER',platform_plan:'INTEGER NOT NULL DEFAULT 0',daily_limit:'INTEGER',demo:'INTEGER NOT NULL DEFAULT 0',task_based:'INTEGER NOT NULL DEFAULT 0',pay_paise:'INTEGER'});
 await db.exec('CREATE TABLE IF NOT EXISTS salary_months(member INTEGER NOT NULL REFERENCES users(id),month TEXT NOT NULL,approved INTEGER NOT NULL,PRIMARY KEY(member,month))');
 await ensureColumns('salary_months',{paise:'INTEGER'});
 await run('UPDATE salary_months SET paise=approved*250 WHERE paise IS NULL');
 await db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_email ON users(email) WHERE email IS NOT NULL');
 await db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_firebase_uid ON users(firebase_uid) WHERE firebase_uid IS NOT NULL');
 await db.exec('CREATE UNIQUE INDEX IF NOT EXISTS one_demo_project ON campaigns(demo) WHERE demo=1');
 if(!await get("SELECT name FROM studio_settings WHERE name='demo_deleted'"))await run("INSERT INTO campaigns(client,title,brief,daily_limit,demo) VALUES(?,?,?,?,1) ON CONFLICT DO NOTHING",
  'Sample client','Campus Awareness Demo','Practice assigning platform tasks for a fictional campus. Use sample links only.',3);
});
await db.transaction(async()=>{
 if(await get("SELECT name FROM studio_settings WHERE name='roster_backfilled'"))return;
 await run('INSERT INTO project_members(campaign,member) SELECT DISTINCT campaign,member FROM tasks WHERE 1=1 ON CONFLICT DO NOTHING');
 await run("INSERT INTO studio_settings(name) VALUES('roster_backfilled')");
});
}
const dayMs = 86400000;
// Provision only the two independent access tables on writable deployments.
// Existing workspaces do not need to rerun the legacy data migrations.
if(!readOnly)await db.transaction(()=>db.exec(accessSchema+reportSchema));
const notices=readOnly?null:await db.transaction(()=>notifications(db,origin.startsWith('https:')?origin:'https://socials.maddsofficial.com'));
const sessionIdle=7*dayMs, sessionLifetime=30*dayMs;
const indiaOffset = 330*60000;
const sqlTime = ms=>new Date(ms).toISOString().slice(0,19).replace('T',' ');
const indiaDay = ()=>new Date(Date.now()+indiaOffset).toISOString().slice(0,10);
// Existing salary history was credited by submission month during backfill.
if(migrate){
await db.transaction(async()=>{
 await run("UPDATE submissions SET approved_month=substr(created,1,7) WHERE status='Approved' AND approved_month IS NULL");
 await run("UPDATE engagement_submissions SET approved_month=substr(created,1,7) WHERE status='Approved' AND approved_month IS NULL");
});
// Keep monthly earnings when a completed project is later deleted.
await db.transaction(async()=>{
 await db.exec("CREATE TABLE IF NOT EXISTS salary_months(member INTEGER NOT NULL REFERENCES users(id),month TEXT NOT NULL,approved INTEGER NOT NULL,PRIMARY KEY(member,month))");
 if(await get("SELECT name FROM studio_settings WHERE name='salary_history_initialized'"))return;
 const history=await all("SELECT t.member,s.created FROM submissions s JOIN tasks t ON t.id=s.task WHERE s.status='Approved'");
 const totals=new Map();
 for(const row of history){
  const month=new Date(Date.parse(row.created.replace(' ','T')+'Z')+indiaOffset).toISOString().slice(0,7);
  const key=row.member+'/'+month;
  totals.set(key,(totals.get(key)||0)+1);
 }
 for(const [key,count] of totals){
  const [member,month]=key.split('/');
  await run('INSERT INTO salary_months(member,month,approved,paise) VALUES(?,?,?,?)',Number(member),month,count,count*250);
 }
 await run("INSERT INTO studio_settings(name) VALUES('salary_history_initialized')");
});
}
async function creditApproved(member,month,paise=250){
 await run('INSERT INTO salary_months(member,month,approved,paise) VALUES(?,?,1,?) ON CONFLICT(member,month) DO UPDATE SET approved=salary_months.approved+1,paise=salary_months.paise+excluded.paise',member,month,paise);
}
async function reviseApproval(member,oldStatus,newStatus,approvedMonth,created,paise=250){
 if((oldStatus==='Approved')===(newStatus==='Approved'))return;
 const today=indiaDay();
 let month=oldStatus==='Approved'?approvedMonth:workMonth(created,today);
 if(!month)fail('Missing payroll month. Check this record.',409);
 if(newStatus==='Approved'&&month!==today.slice(0,7)&&await get('SELECT claim_id FROM salary_claim_months WHERE member=? AND month=?',member,month))month=today.slice(0,7);
 if(await get('SELECT claim_id FROM salary_claim_months WHERE member=? AND month=?',member,month))fail('This salary month has already been claimed. Contact the admin to correct its payment record.',409);
 if(newStatus==='Approved')await creditApproved(member,month,paise);
 else await run('UPDATE salary_months SET approved=CASE WHEN approved>0 THEN approved-1 ELSE 0 END,paise=CASE WHEN paise>=? THEN paise-? ELSE 0 END WHERE member=? AND month=?',paise,paise,member,month);
 return month;
}
if(migrate){
await db.transaction(async()=>{
 if(await get("SELECT name FROM studio_settings WHERE name='task_salary_backfilled'"))return;
 const proofs=await all("SELECT t.member,s.created FROM engagement_submissions s JOIN engagement_tasks t ON t.id=s.task WHERE s.status='Approved'");
 for(const proof of proofs){
  const month=new Date(Date.parse(proof.created.replace(' ','T')+'Z')+indiaOffset).toISOString().slice(0,7);
  await creditApproved(proof.member,month);
 }
 await run("INSERT INTO studio_settings(name) VALUES('task_salary_backfilled')");
});
startup('Checking removed accounts');
await db.transaction(()=>cleanRemovedMembers(db));
}
function monthlySalary(month,approved,paise){
 return {month,approved:Number(approved),amount:Number(paise)/100};
}
async function requireRunning(id){
 if((await get('SELECT stopped FROM campaigns WHERE id=?',id))?.stopped)fail('This campaign has stopped accepting work.',409);
}
async function projectUsage(id,portal,member) {
 const start=Date.parse(indiaDay()+'T00:00:00Z')-indiaOffset;
 const row=await get('SELECT COUNT(*) AS used FROM submissions s JOIN tasks t ON t.id=s.task WHERE t.campaign=? AND s.created>=? AND s.created<?'+(portal?' AND t.portal=?':'')+(member?' AND t.member=?':''),id,sqlTime(start),sqlTime(start+dayMs),...(portal?[portal]:[]),...(member?[member]:[]));
 const extra=await get('SELECT COUNT(*) AS used FROM engagement_submissions s JOIN engagement_tasks t ON t.id=s.task WHERE t.campaign=? AND s.status<>\'Rejected\' AND s.created>=? AND s.created<?'+(portal?' AND t.portal=?':'')+(member?' AND t.member=?':''),id,sqlTime(start),sqlTime(start+dayMs),...(portal?[portal]:[]),...(member?[member]:[]));
 return Number(row.used)+Number(extra.used);
}
function dailyLimit(value) {
 const limit=Number(value);
 if(!Number.isInteger(limit)||limit<1||limit>1000)fail('Choose a daily limit from 1 to 1,000.');
 return limit;
}
function canonicalize(value, portal) {
 let url;
 try { url = new URL(value); } catch { fail('Enter a valid public link.'); }
 if (url.protocol !== 'https:' || url.username || url.password || url.port) fail('Use a standard HTTPS link.');
 const host = url.hostname.toLowerCase().replace(/\.$/, '');
 if (portal !== 'Other' && !portals[portal].some(domain => host === domain || host.endsWith('.' + domain))) fail('This URL does not match the assigned portal.');
 if (!host.includes('.') || !/[a-z]/i.test(host.split('.').at(-1)) || host.endsWith('.localhost') || host.endsWith('.local')) fail('Use a public website URL.');
 for (const key of [...url.searchParams.keys()]) if (/^(utm_|fbclid$|gclid$)/i.test(key)) url.searchParams.delete(key);
 url.searchParams.sort();
 return host.replace(/^www\./,'') + url.pathname.replace(/\/+$/,'') + url.search;
}
async function checkDuplicate(canonical,editingId=0){
 const existing=await get('SELECT id FROM submissions WHERE canonical=? AND id<>? LIMIT 1',canonical,editingId);
 if(existing)fail('This link has already been submitted. Enter a different link.',409);
}
function proofMode(task){
 // Historical 'link' tasks were upgraded to screenshot requirements.
 if(task.submission_mode==='link_only')return 'link_only';
 // Also cover Instagram tasks created when admins could request a comment URL.
 if(task.portal==='Instagram')return 'screenshot';
 return ['legacy','link'].includes(task.submission_mode)?'both':task.submission_mode;
}
// Keep only short-lived server-computed fingerprints, never failed image bytes.
const pngRetries=new Map();
async function engagementProof(task,data,identity,previous){
 const mode=proofMode(task);
 if(!['screenshot','both','link_only'].includes(mode))fail('This task has an unsupported submission requirement.');
 const needsLink=mode!=='screenshot';
 let link=null;
 if(needsLink){
  const oldLink=previous?.link||(previous?.format==='link'?previous.evidence:'');
  link=field(data.link??data.evidence??oldLink,'Published link',1800);
  const canonical=canonicalize(link,task.portal);
  if(mode==='link_only'){
   const evidenceHash=createHash('sha256').update(canonical).digest('hex');
   return {format:'link',evidence:link,evidenceHash,link,cloudId:null,imageHash:null,comment:null,review:null,scan:null};
  }
 }
 const newImage=data.screenshot||(typeof data.evidence==='string'&&data.evidence.startsWith('data:image/')?data.evidence:'');
 if(!newImage&&previous?.status!=='Rejected'&&previous?.cloud_id&&previous.account_key===identity.key){
  return {format:mode,evidence:previous.evidence,evidenceHash:previous.evidence_hash,link,cloudId:previous.cloud_id,imageHash:previous.image_hash,comment:previous.comment_text,review:previous.ocr_review,scan:previous.ai_scan};
 }
 if(!newImage&&previous)fail('Upload a screenshot showing your username and full comment so we can check this proof.',422);
 // Installed clients may still send a JSON data URL. New clients upload the original file.
 const file=newImage instanceof File;
 const match=!file&&typeof newImage==='string'&&newImage.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
 if(!file&&!match)fail('Upload a PNG, JPG, or WebP screenshot.');
 const bytes=file?Buffer.from(await newImage.arrayBuffer()):Buffer.from(match[2],'base64');
 const evidenceHash=createHash('sha256').update(bytes).digest('hex');
 // Re-uploading the same converted PNG on edit must retain its source fingerprint.
 let imageHash=previous?.evidence_hash===evidenceHash&&previous.image_hash?previous.image_hash:evidenceHash;
 const scope=JSON.stringify([task.member,task.id,previous?.id,identity.key,data.assignedComment]);
 if(data.pngRetry){
  const prior=pngRetries.get(data.pngRetry);
  if(!prior||prior.until<Date.now()||prior.scope!==scope||!file||newImage.type!=='image/png')
   fail('Screenshot retry expired. Please select the original and submit again.',409);
  pngRetries.delete(data.pngRetry);
  imageHash=prior.hash;
 }
 if(previous?.account_key&&previous.account_key!==identity.key&&
    [imageHash,evidenceHash].some(hash=>hash===previous.image_hash||hash===previous.evidence_hash))
  fail('Upload a different screenshot showing the new username.',422);
 let prepared;
 try{
  prepared=await imageJob(()=>prepareImage(bytes,file?newImage.type:'image/'+match[1]));
 }catch(error){
  if(file&&!data.pngRetry&&error.proofReason==='decode_failed'){
   const now=Date.now();
   for(const [token,item] of pngRetries)if(item.until<=now)pngRetries.delete(token);
   if(pngRetries.size>=256)pngRetries.delete(pngRetries.keys().next().value);
   error.pngRetry=randomBytes(24).toString('hex');
   pngRetries.set(error.pngRetry,{scope,hash:evidenceHash,until:now+120000});
  }
  throw error;
 }
 // Scan once outside the transaction. Unverified screenshots remain submitted for admin review.
 const expected=task.assigned_comments?(previous?previous.assigned_comment:data.assignedComment):null;
 const otherComments=expected?(await all('SELECT assigned_comments FROM engagement_tasks WHERE campaign=? AND task_key=? AND deleted=0',task.campaign,task.task_key))
  .flatMap(row=>JSON.parse(row.assigned_comments||'[]')).filter(line=>line!==expected):[];
 const scan=task.portal==='Instagram'?await scanProof({voting:votingTask(task),bytes:prepared,member:task.member,username:identity.username,platform:task.portal,expected,otherComments}):null;
 if(scan?.status==='comment_missing')fail('Assigned comment not found. Upload a screenshot showing the full posted comment for this slot.',422);
 const asset=await uploadProof(task.campaign,await imageJob(()=>optimizedProof(prepared)));
 data.createdAssets.push(asset.id);
 return {format:mode,evidence:asset.url,evidenceHash,imageHash,cloudId:asset.id,link,comment:scan?.comment??null,review:null,scan:scan?.status??null};
}
// Match the roster's equal monthly shares, while reserving any larger assigned workload.
async function reservations(){
 const month=indiaDay().slice(0,7);
 const rows=await all(`WITH roster AS (
  SELECT p.campaign,p.member,p.allocation,p.joined_on,ROW_NUMBER() OVER(PARTITION BY p.campaign ORDER BY p.member) AS pos,
  COUNT(*) OVER(PARTITION BY p.campaign) AS size FROM project_members p JOIN users u ON u.id=p.member WHERE u.archived_at IS NULL
 ), work AS (
  SELECT campaign,member,COUNT(*) AS assigned FROM tasks WHERE due>=? AND due<=? GROUP BY campaign,member
 ) SELECT c.id,c.start_date,c.end_date,c.working_days,c.duration_target,r.allocation,r.joined_on,r.member,r.pos,r.size,(SELECT COUNT(*) FROM tasks t WHERE t.campaign=c.id AND t.member=r.member AND t.urgent_deadline IS NULL AND t.status='Approved') AS approved,CASE WHEN c.duration_target IS NULL THEN m.target ELSE c.duration_target END AS target,w.assigned FROM roster r JOIN campaigns c ON c.id=r.campaign
 LEFT JOIN monthly_targets m ON m.campaign=r.campaign AND m.month=?
 LEFT JOIN work w ON w.campaign=r.campaign AND w.member=r.member`,month+'-01',month+'-31',month);
 return rows.map(row=>{
  const share=row.allocation??(Math.floor(Number(row.target)/row.size)+Number(row.pos<=Number(row.target)%row.size));
  const dated=row.duration_target!=null;
  return {project:row.id,member:row.member,start:dated?memberWindow(row,row.joined_on).start_date:month+'-01',end:dated?row.end_date:month+'-31',
   daily:dated?Math.ceil(share/Math.max(1,scheduleDays(memberWindow(row,row.joined_on)))):0,amount:Math.max(share,Number(row.assigned||0)),finished:dated&&Number(row.approved)>=share};
 });
}
async function memberAvailability(start=indiaDay(),end=start,exclude=null){
 const bookings=(await reservations()).filter(r=>r.project!==exclude && r.start<=end && r.end>=start);
 const members=await all("SELECT id,monthly_capacity FROM users WHERE role='team' AND archived_at IS NULL");
 return Object.fromEntries(members.map(m=>{
  const own=bookings.filter(r=>r.member===m.id);
  const peak=Math.max(0,...own.map(r=>own.filter(other=>other.start<=r.start&&other.end>=r.start).reduce((n,item)=>n+item.amount,0)));
  return [m.id,own.some(r=>r.finished)?0:Math.max(0,m.monthly_capacity-peak)];
 }));
}
async function durationAllocation(campaign,member){
 const project=await get('SELECT start_date,end_date,duration_target,working_days FROM campaigns WHERE id=?',campaign);
 if(project?.duration_target==null)return null;
 const roster=await all('SELECT p.member,p.allocation,p.platforms,p.joined_on FROM project_members p JOIN users u ON u.id=p.member WHERE p.campaign=? AND u.archived_at IS NULL ORDER BY p.member',campaign);
 const index=roster.findIndex(row=>row.member===member);
 if(index<0)return null;
 const share=roster[index].allocation??(Math.floor(project.duration_target/roster.length)+Number(index<project.duration_target%roster.length));
 const counts=await get("SELECT COUNT(*) AS occupied,COUNT(CASE WHEN status='Approved' THEN 1 END) AS approved FROM tasks WHERE campaign=? AND member=? AND urgent_deadline IS NULL AND status IN ('Submitted','Approved','Changes requested')",campaign,member);
 return {...memberWindow(project,roster[index].joined_on),share,occupied:Number(counts.occupied),approved:Number(counts.approved)};
}
function scheduleDays(plan){
 const duration=(Date.parse(plan.end_date)-Date.parse(plan.start_date))/dayMs+1;
 return duration;
}
function memberWindow(plan,joined){
 if(!joined||joined<=plan.start_date)return plan;
 const span=Date.parse(plan.end_date)-Date.parse(plan.start_date);
 const elapsed=Date.parse(joined)-Date.parse(plan.start_date);
 const days=scheduleDays(plan);
 const remaining=elapsed>span?0:days===1?0:days-1-Math.floor((elapsed-dayMs)*(days-1)/span);
 return {...plan,start_date:joined,working_days:remaining};
}
async function scheduledRemaining(project,member,allocation){
 const today=indiaDay();
 if(today<allocation.start_date||today>allocation.end_date)return 0;
 const days=scheduleDays(allocation);
 const span=Date.parse(allocation.end_date)-Date.parse(allocation.start_date);
 const elapsed=Date.parse(today)-Date.parse(allocation.start_date);
 const slots=span?1+Math.floor(elapsed*(days-1)/span):days;
 const released=Math.floor(allocation.share*slots/days);
 const history=await all("SELECT MIN(s.created) AS first_submission FROM tasks t JOIN submissions s ON s.task=t.id WHERE t.campaign=? AND t.member=? AND t.urgent_deadline IS NULL AND t.status IN ('Submitted','Approved','Changes requested') GROUP BY t.id",project,member);
 const dates=new Set(history.map(row=>new Date(Date.parse(row.first_submission.replace(' ','T')+'Z')+indiaOffset).toISOString().slice(0,10)));
 dates.add(today);
 const reserved=Math.max(0,Math.min(days,allocation.share)-dates.size);
 return Math.max(0,Math.min(released,allocation.share-reserved)-allocation.occupied);
}
async function addProjectMembers(data){
  const campaign=Number(data.campaign);
  if(!await get('SELECT id FROM campaigns WHERE id=?',campaign))fail('Project unavailable.',404);
  if(!Array.isArray(data.members)||!data.members.length)fail('Select a team member.');
  const dates=await get('SELECT start_date,end_date FROM campaigns WHERE id=?',campaign);
  const available=await memberAvailability(dates.start_date||indiaDay(),dates.end_date||indiaDay(),campaign);
  for(const id of new Set(data.members)){
   if(available[id]===0)fail('A selected member is fully allocated this month. Refresh to see current capacity.',409);
   const member=await get("SELECT id FROM users WHERE id=? AND role='team' AND active=1",Number(id));
   if(!member)fail('Select an active team member.');
   await run('INSERT INTO project_members(campaign,member,joined_on) VALUES(?,?,?) ON CONFLICT DO NOTHING',campaign,member.id,indiaDay());
  }
}
async function allocateRoster(id,selections){
 const plan=await get('SELECT * FROM campaigns WHERE id=?',id);
 const roster=await all('SELECT p.* FROM project_members p JOIN users u ON u.id=p.member WHERE p.campaign=? AND u.active=1 ORDER BY p.member',id);
 const limits=await all('SELECT portal,daily_limit FROM portal_limits WHERE campaign=?',id);
 const available=await memberAvailability(plan.start_date,plan.end_date,id);
 const shares=[];
 for(const row of roster){
  if(plan.task_based)continue;
  const pick=selections?.[row.member]??(row.platforms?JSON.parse(row.platforms):limits.map(p=>p.portal));
  if(!Array.isArray(pick)||!pick.length||pick.some(p=>!limits.some(l=>l.portal===p))){const member=await get('SELECT name FROM users WHERE id=?',row.member);fail('Select at least one enabled project platform for '+(member?.name||'this member')+'.');}
  await run('UPDATE project_members SET platforms=? WHERE campaign=? AND member=?',JSON.stringify([...new Set(pick)]),id,row.member);
  if(plan.duration_target==null)continue;
  const daily=limits.filter(limit=>pick.includes(limit.portal)).reduce((sum,limit)=>sum+limit.daily_limit,0);
  const days=scheduleDays(memberWindow(plan,row.joined_on));
  if(!days)fail("There are no project workdays left for this member.",409);
  const allocation=await durationAllocation(id,row.member);
  const floor=Math.max(days,allocation.occupied);
  const completed=row.allocation!=null && allocation.approved>=row.allocation;
  const remainingDays=scheduleDays(memberWindow(plan,indiaDay()));
  const usedToday=await projectUsage(id,null,row.member);
  const cap=completed?allocation.occupied:Math.min(available[row.member],daily*days,allocation.occupied+Math.max(0,daily*remainingDays-usedToday));
  if(cap<floor)fail('A selected member has insufficient available capacity on their assigned platforms.',409);
  shares.push({member:row.member,floor,cap});
 }
 if(!shares.length)return;
 const former=await get("SELECT COUNT(*) AS n FROM tasks t WHERE campaign=? AND urgent_deadline IS NULL AND status='Approved' AND NOT EXISTS(SELECT 1 FROM project_members m JOIN users u ON u.id=m.member WHERE m.campaign=t.campaign AND m.member=t.member AND u.archived_at IS NULL)",id);
 const target=plan.duration_target-Number(former.n);
 let left=target-shares.reduce((n,r)=>n+r.floor,0);
 if(left<0||shares.reduce((n,r)=>n+r.cap,0)<target)fail('The roster cannot cover this target within its working days and available limits.',409);
 while(left){
  const open=shares.filter(r=>r.floor<r.cap);
  const part=Math.max(1,Math.floor(left/open.length));
  for(const r of open){const add=Math.min(part,left,r.cap-r.floor);r.floor+=add;left-=add;}
 }
 for(const r of shares)await run('UPDATE project_members SET allocation=? WHERE campaign=? AND member=?',r.floor,id,r.member);
}
async function validateDurationStaffing(project){
 const plan=await get('SELECT start_date,end_date,duration_target,working_days FROM campaigns WHERE id=?',project);
 if(plan?.duration_target==null)return;
 const days=scheduleDays(plan);
 const platforms=await get('SELECT SUM(daily_limit) AS capacity FROM portal_limits WHERE campaign=?',project);
 const availability=await memberAvailability(plan.start_date,plan.end_date,project);
 const roster=await all('SELECT p.member,p.allocation,p.platforms,p.joined_on FROM project_members p JOIN users u ON u.id=p.member WHERE p.campaign=? AND u.archived_at IS NULL ORDER BY p.member',project);
 for(const [index,row] of roster.entries()){
  const days=scheduleDays(memberWindow(plan,row.joined_on));
  const share=row.allocation??(Math.floor(plan.duration_target/roster.length)+Number(index<plan.duration_target%roster.length));
  if(share<days)fail('Each member needs at least one link per working day. Adjust the target, roster or working days.',409);
  if(Math.ceil(share/days)>Number(platforms.capacity))fail('Project platform limits cannot cover the member share over the selected working days.',409);
  if(share>availability[row.member])fail('A member lacks capacity for this share across overlapping projects. Adjust the team or target.',409);
 }
}
function durationTarget(value){
 const target=Number(value);
 if(!Number.isSafeInteger(target)||target<1||target>1000000)fail('Enter a project target between 1 and 1,000,000 links.');
 return target;
}
function validateProjectDates(start,end,today){
 for(const value of [start,end]){
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||!Number.isFinite(Date.parse(value))||new Date(value).toISOString().slice(0,10)!==value)fail('Choose valid start and end dates.');
 }
 if(start<today)fail('Project start date must be today or later (India time).');
 if(end<start)fail('Project end date must be on or after the start date.');
}
async function savePlatforms(id,limits){
  if(!limits || !Object.keys(limits).length)fail('Select at least one platform and enter its daily limit.');
  await run('DELETE FROM portal_limits WHERE campaign=?',id);
  for(const [portal,value] of Object.entries(limits)){
   if(!Object.hasOwn(portals,portal))fail('Unknown platform.');
   await run('INSERT INTO portal_limits(campaign,portal,daily_limit) VALUES(?,?,?)',id,portal,dailyLimit(value));
  }
}
function payRate(value){
 if(value==null||value==='')return null;
 const paise=Math.round(Number(value)*100);
 if(!Number.isFinite(Number(value))||paise<1||paise>10000000||Math.abs(Number(value)*100-paise)>0.000001)fail('Enter a price in rupees with at most two decimal places.');
 return paise;
}
async function preparePreference(data){
 if(!['UPI','Cash'].includes(data.preference))fail('Choose UPI or Cash. Refresh the salary page if needed.');
 if(data.preference==='Cash'){
  if(data.qr)fail('Remove the QR screenshot for cash payments.');
  return;
 }
 if(typeof data.qr!=='string'||data.qr.length>2000000||!/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(data.qr))fail('Upload your UPI QR screenshot.');
 data.qr=await imageJob(async()=>{
  try{
   const image=sharp(Buffer.from(data.qr.split(',')[1],'base64'),{limitInputPixels:3240000,failOn:'error'});
   const meta=await image.metadata();
   if(meta.format!=='jpeg'||Math.min(meta.width,meta.height)<150||Math.max(meta.width,meta.height)>1800)throw Error();
   const bytes=await image.rotate().jpeg({quality:95}).toBuffer();
   return 'data:image/jpeg;base64,'+bytes.toString('base64');
  }catch{fail('Upload a clear UPI QR screenshot, at least 150 pixels on each side.')}
 });
}
async function listClaims(member){
 const rows=await all('SELECT pref.preference,r.delivery,r.attempt,r.updated,p.paid_on,p.method,p.reference,c.claim_id,c.member,u.name,c.claimed_on,c.status,m.month,m.approved,m.paise FROM salary_claims c JOIN users u ON u.id=c.member JOIN salary_claim_months m ON m.claim_id=c.claim_id LEFT JOIN salary_preferences pref ON pref.claim_id=c.claim_id LEFT JOIN salary_payments p ON p.claim_id=c.claim_id LEFT JOIN salary_reports r ON r.claim_id=c.claim_id '+(member==null?'':'WHERE c.member=? ')+'ORDER BY c.claimed_on DESC,c.claim_id,m.month',...(member==null?[]:[member]));
 const claims=new Map();
 for(const row of rows){
  if(!claims.has(row.claim_id))claims.set(row.claim_id,{preference:row.preference,report:member==null&&row.delivery?{delivery:row.delivery,attempt:row.attempt,updated:row.updated}:undefined,id:row.claim_id,member:row.member,paidOn:row.paid_on,method:row.method,reference:row.reference,name:row.name,date:row.claimed_on,status:row.status,months:[],approved:0,amount:0});
  const claim=claims.get(row.claim_id);
  claim.months.push(row.month);
  claim.approved+=Number(row.approved);
  claim.amount+=Number(row.paise)/100;
 }
 return [...claims.values()];
}
// Hour limits are elapsed time from assignment, shared by every member. Keep
// the original instant when editing unrelated fields, even after expiry.
function hourWindow(data,previous){
 if(data.expiryMode==='date')return null;
 if(data.expiryMode==='keep'||(data.expiryHours==null&&data.expiryMode!=='hours')){
  if(previous?.expires_at)return previous;
  if(data.expiryMode==='keep')fail('Choose a new expiry for this task.');
  return null;
 }
 const hours=Number(data.expiryHours);
 const now=Date.now();
 const end=now+hours*3600000;
 if(!['number','string'].includes(typeof data.expiryHours)||!Number.isSafeInteger(hours)||hours<1||end+indiaOffset>=Date.UTC(10000,0,1)){
  fail('Enter a positive whole number of hours.');
 }
 const localEnd=new Date(end+indiaOffset).toISOString();
 return {expires_at:new Date(end).toISOString(),start_date:new Date(now+indiaOffset).toISOString().slice(0,10),
  end_date:localEnd.slice(0,10),urgent_deadline:localEnd.slice(0,16)};
}
function expired(task,now=Date.now()){
 if(task.expires_at)return now>=Date.parse(task.expires_at);
 if(task.urgent_deadline)return now>=Date.parse(task.urgent_deadline+':00+05:30');
 return !!task.end_date&&task.end_date<indiaDay();
}
function visibleTasks(rows,admin){
 for(const row of rows)if(isUsernameTask(row))row.username_limit=row.submission_limit/row.comments_per_id;
 if(admin)return rows;
 const now=Date.now();
 return rows.filter(task=>(!task.task_state||task.task_state==='Active')&&
  ((!expired(task,now)&&now<taskWindowEnd(task))||Number(task.correction_until)>now));
}

// Original task keys are hexadecimal. Version new Instagram groups without
// migrating historical rows or changing the IDs referenced by existing proofs.
// Immutable task type, following the existing ig2- key convention.
function votingTask(task){return task?.task_key?.startsWith('vote-')}
function isUsernameTask(task){
 return task?.portal==='Instagram'&&task.task_key?.startsWith('ig2-');
}
async function checkUsernameSlot(task,key,exclude=null){
 if(!isUsernameTask(task))return;
 const other=await get(`SELECT 1 AS used FROM engagement_submissions s
  JOIN engagement_tasks t ON t.id=s.task WHERE t.campaign=? AND t.task_key=?
  AND s.task<>? AND s.account_key=? AND s.status<>'Rejected' AND s.id<>? LIMIT 1`,
  task.campaign,task.task_key,task.id,key,exclude??-1);
 if(other)fail('Another member is using this username on this task. Choose a different username.',409);
}

// Each member owns an ordered list. The proof snapshots the exact text, including on rejection.
async function commentPlan(data,portal,selected,assignments,limit){
 const existing=assignments.some(r=>r.assigned_comments);
 if(!existing && data.commentPlan==null)return null;
 if(portal!=='Instagram'||!Array.isArray(data.commentPlan))fail('Keep assigned comments on Instagram. Refresh the task editor.');
 if(!existing&&assignments.some(r=>Number(r.proofs)))fail('Cannot add assigned comments after submissions have started.',409);
 const plan=new Map(),seen=new Set();
 const old=new Map(assignments.map(r=>[r.member,r]));
 for(const entry of data.commentPlan){
  const id=entry?.member,lines=entry?.lines;
  if(!selected.has(id)||plan.has(id)||!Array.isArray(lines)||lines.length!==limit)fail('Provide one comment per submission for each selected member.');
  const row=old.get(id);
  const original=JSON.parse(row?.assigned_comments||'[]');
  if(JSON.stringify(entry.original??[])!==JSON.stringify(original))fail('Comment assignments changed. Refresh the task.',409);
  for(const line of lines){
   if(typeof line!=='string'||!line.trim()||line!==line.trim()||/[\r\n]/.test(line)||line.length>2200)fail('Use one non-empty comment per line, up to 2,200 characters.');
   const key=line.normalize('NFKC').replace(/[\u200B\uFEFF]/g,'').replace(/\s+/g,' ').trim().toLowerCase();
   if(!key||seen.has(key))fail('Each assigned comment must be unique.');
   seen.add(key);
  }
  if(row&&Number(row.proofs)){
   const proofs=await all('SELECT assigned_comment FROM engagement_submissions WHERE task=?',row.id);
   if(proofs.some(p=>!lines.includes(p.assigned_comment)))fail('Keep all comments with proof on their original member.',409);
  }
  plan.set(id,JSON.stringify(lines));
 }
 if(plan.size!==selected.size)fail('Missing comment assignments. Refresh the task.');
 return plan;
}
async function validateAssignedComment(task,line){
 if(!task.assigned_comments)return;
 if(!JSON.parse(task.assigned_comments).includes(line))fail('Choose one of your assigned comments.',409);
 if(await get("SELECT id FROM engagement_submissions WHERE task=? AND assigned_comment=? AND status<>'Rejected'",task.id,line))
  fail('This comment already has a submission.',409);
}

// A post has one assignment per member. Keep the assignment IDs referenced by proofs.
async function saveEngagementTask(data,taskKey=null,urgent=false){
 const project=Number(data.campaign);
 const campaign=await get('SELECT start_date,end_date,task_based FROM campaigns WHERE id=?',project);
 if(!campaign)fail('Project unavailable.',404);
 const assignments=taskKey?await all(
  "SELECT t.*,u.active,(SELECT COUNT(*) FROM engagement_submissions s WHERE s.task=t.id) AS proofs,(SELECT COUNT(*) FROM engagement_submissions s WHERE s.task=t.id AND s.status<>'Rejected') AS active_proofs FROM engagement_tasks t JOIN users u ON u.id=t.member WHERE t.campaign=? AND t.task_key=? AND t.deleted=0",
  project,taskKey
 ):[];
 const previous=assignments[0];
 if(previous?.task_state==='Stopped')fail('A stopped task cannot be edited.',409);
 if(taskKey&&!previous)fail('This task is no longer available. Refresh the project.',404);
 if(!previous){
  await requireRunning(project);
  if(!campaign.task_based&&!urgent&&!data.urgentDeadline)fail('Mark this project as task-based before creating post tasks.');
 }
 const title=field(data.title,'Task name');
 const instructions=data.instructions===undefined?(previous?.instructions??''):data.instructions;
 if(typeof instructions!=='string'||instructions.length>1500)fail('Task instructions must be text up to 1,500 characters.');
 const voting=previous?votingTask(previous):data.taskType==='voting';
 if(data.taskType!==undefined&&data.taskType!==(voting?'voting':'regular'))fail('Task type cannot be changed.',409);
 if(voting){
  if(urgent||data.portal&&data.portal!=='Instagram'||data.commentPlan)fail('Voting requires Instagram and one screenshot per ID.');
  data={...data,portal:'Instagram',submissionMode:'screenshot',commentsPerId:1,submissionLimit:1,usernamesPerMember:undefined};
 }
 const portal=field(data.portal,'Platform');
 if(!selectablePortals.includes(portal))fail('Choose a supported task platform.');
 const taskPay=voting?100:data.keepPay?(previous?.pay_paise??null):payRate(data.taskPay);
 const commentsPerId=portal==='Instagram'?commentLimit(data.commentsPerId??(previous?.portal==='Instagram'?previous.comments_per_id:1)):1;
 const byUsername=previous?isUsernameTask(previous):portal==='Instagram'&&data.usernamesPerMember!==undefined;
 if(byUsername&&(portal!=='Instagram'||data.usernamesPerMember===undefined))fail('Keep this Instagram task on Instagram and refresh the editor.',409);
 if(!byUsername&&data.usernamesPerMember!==undefined)fail('This task uses a total submission limit.',409);
 const units=Number(byUsername?data.usernamesPerMember:data.submissionLimit);
 const submissionLimit=units*(byUsername?commentsPerId:1);
 if(!Number.isSafeInteger(units)||units<1||!Number.isSafeInteger(submissionLimit)||submissionLimit>1000000)fail('Enter a total between 1 and 1,000,000 submissions per member.');
 const submissionMode=portal==='Instagram'&&data.submissionMode!=='link_only'?'screenshot':field(data.submissionMode,'Submission proof');
 if(!['screenshot','both','link_only'].includes(submissionMode))fail('Choose a valid proof requirement.');
 const targetUrl=field(data.targetUrl,'Post link',1800);
 canonicalize(targetUrl,portal);

 const today=indiaDay();
 const window=hourWindow(data,previous);
 const startDate=window?.start_date||data.startDate||today,endDate=window?.end_date||data.endDate||data.due;
 if(window&&((campaign.start_date&&startDate<campaign.start_date)||(campaign.end_date&&endDate>campaign.end_date))){
  fail('The hours must fit within the project dates. Choose fewer hours or set specific dates.');
 }
 const validDate=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
 if(!validDate(startDate)||!validDate(endDate)||startDate>endDate||
    (startDate<today&&startDate!==previous?.start_date)||(endDate<today&&endDate!==previous?.end_date)||
    (campaign.start_date&&startDate<campaign.start_date)||(campaign.end_date&&endDate>campaign.end_date)){
  fail('Choose valid task dates within the project. Past dates can only be kept unchanged.');
 }
 const deadline=window?(urgent||previous?.urgent_deadline?window.urgent_deadline:null):data.urgentDeadline||null;
 if(urgent&&!deadline)fail('Choose an urgent task deadline.');
 if(previous&&Boolean(deadline)!==Boolean(previous.urgent_deadline))fail('Keep the original task type.');
 if(deadline&&!window){
  const time=Date.parse(deadline+':00+05:30');
  if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(deadline)||!Number.isFinite(time)||new Date(time+indiaOffset).toISOString().slice(0,16)!==deadline||
     (time<=Date.now()&&deadline!==previous?.urgent_deadline)||endDate!==deadline.slice(0,10))fail('Choose a valid deadline in India time on the last day of the task.');
 }

 const selected=new Set((Array.isArray(data.members)?data.members:[]).map(Number));
 // Inactive assignees are hidden in the editor. Keep their existing work and proofs.
 for(const row of assignments)if(!row.active)selected.add(row.member);
 if(!selected.size)fail('Select at least one project member.');
 const roster=await all('SELECT p.member FROM project_members p JOIN users u ON u.id=p.member WHERE p.campaign=? AND u.active=1',project);
 const allowed=new Set([...roster,...assignments].map(row=>row.member));
 for(const member of selected)if(!allowed.has(member))fail('Choose active members assigned to this project.');
 const used=Math.max(0,...assignments.map(row=>Number(row.active_proofs)));
 if(assignments.some(row=>Number(row.proofs))){
  if(portal==='Instagram'&&commentsPerId<previous.comments_per_id)await checkLimitChange(db,project,taskKey,commentsPerId);
  if(!voting&&submissionLimit<used)fail('A member already submitted '+used+' proofs. Set the limit to at least '+used+'.',409);
  if(assignments.some(row=>Number(row.proofs)>0&&!selected.has(row.member)))fail('Members who submitted proof must remain on this task.',409);
  if(portal!==previous.portal||submissionMode!==proofMode(previous)){
   fail('This task has submissions. Keep its platform and proof type unchanged.',409);
  }
 }

 const plan=await commentPlan(data,portal,selected,assignments,submissionLimit);
 const key=taskKey||(voting?'vote-':byUsername?'ig2-':'')+randomBytes(16).toString('hex');
 const values=[title,instructions.trim(),portal,targetUrl,endDate,submissionMode,submissionLimit,commentsPerId,deadline,startDate,endDate,taskPay,window?.expires_at??null];
 if(previous){
  for(const row of assignments){
   if(!selected.has(row.member)){
    await notices.taskEvent('post',row.id,'cancelled','Task assignment removed');
    await run('DELETE FROM engagement_tasks WHERE id=?',row.id);
   }
   if(plan?.has(row.member)&&plan.get(row.member)!==row.assigned_comments)
    await run('UPDATE engagement_tasks SET assigned_comments=? WHERE id=?',plan.get(row.member),row.id);
   selected.delete(row.member);
  }
  await run('UPDATE engagement_tasks SET title=?,instructions=?,portal=?,target_url=?,due=?,submission_mode=?,submission_limit=?,comments_per_id=?,urgent_deadline=?,start_date=?,end_date=?,pay_paise=?,expires_at=? WHERE campaign=? AND task_key=? AND deleted=0',...values,project,key);
  const changed=['title','instructions','portal','target_url','due','submission_mode','submission_limit','comments_per_id','urgent_deadline','start_date','end_date','pay_paise','expires_at'].some((column,index)=>String(previous[column]??'')!==String(values[index]??''));
  if(changed)for(const row of assignments){
   if(await get('SELECT id FROM engagement_tasks WHERE id=?',row.id))await notices.taskEvent('post',row.id,'updated','Task updated');
  }
 }
 for(const member of selected){
  const inserted=await get('INSERT INTO engagement_tasks(campaign,task_key,member,title,instructions,portal,target_url,due,submission_mode,submission_limit,comments_per_id,urgent_deadline,start_date,end_date,pay_paise,expires_at,task_state) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id',project,key,member,...values,previous?.task_state??'Active');
  if(plan)await run('UPDATE engagement_tasks SET assigned_comments=? WHERE id=?',plan.get(member),inserted.id);
  await notices.taskEvent('post',inserted.id,'assigned','New task assigned');
 }
 if(voting){
  const slots=await all(`SELECT t.id,u.social_accounts,(SELECT COUNT(*) FROM engagement_submissions s WHERE s.task=t.id) AS used
   FROM engagement_tasks t JOIN users u ON u.id=t.member WHERE t.campaign=? AND t.task_key=? AND t.deleted=0`,project,key);
  for(const row of slots){
   const ids=new Set(JSON.parse(row.social_accounts||'[]').filter(a=>a.platform==='Instagram').map(a=>accountKey(a.username)));
   await run('UPDATE engagement_tasks SET submission_limit=? WHERE id=?',Math.max(1,ids.size,Number(row.used)),row.id);
  }
 }
 return {taskKey:key};
}

// Check before uploading, then again inside the serialized write to handle simultaneous submissions.
async function checkComment(data,user,editing){
 const prior=editing?await get('SELECT s.* FROM engagement_submissions s JOIN engagement_tasks t ON t.id=s.task WHERE s.id=? AND t.member=? AND t.deleted=0',Number(data.submission),user.id):null;
 if(editing&&!prior)fail('Task submission unavailable.',404);
 if(editing&&!['Submitted','Changes requested'].includes(prior.status))fail('This task submission is no longer editable.',409);
 // Keep these checks in one round trip, including when rechecking under the write lock.
 const task=await get(`SELECT t.*,c.stopped,c.start_date AS project_start,c.end_date AS project_end,u.social_accounts,
  EXISTS(SELECT 1 FROM project_members m WHERE m.campaign=t.campaign AND m.member=t.member) AS assigned,
  (SELECT COUNT(*) FROM engagement_submissions s WHERE s.task=t.id AND s.status<>'Rejected') AS submissions_used,
  (SELECT COUNT(*) FROM engagement_submissions s JOIN engagement_tasks other ON other.id=s.task
   WHERE other.campaign=t.campaign AND other.task_key=t.task_key AND other.portal=t.portal AND s.status<>'Rejected' AND s.account_key=?) AS comments_used
  FROM engagement_tasks t JOIN campaigns c ON c.id=t.campaign JOIN users u ON u.id=t.member
  WHERE t.id=? AND t.member=? AND t.deleted=0`,(data.username===undefined?prior?.account_key:accountKey(data.username))||'',editing?prior.task:Number(data.task),user.id);
 if(!task)fail('Task unavailable.',404);
 if(task.stopped)fail('This campaign has stopped accepting work.',409);
 if(task.task_state!=='Active')fail('This task is '+task.task_state.toLowerCase()+'. Submissions are closed.',409);
 const now=indiaDay();
 if(((task.project_start&&now<task.project_start)||(task.project_end&&now>task.project_end)||(task.start_date&&now<task.start_date)||expired(task))&&!correctionOpen(prior))fail('This task is outside its submission window.',409);
 if(!['Assigned','Changes requested','Submitted','Approved','Rejected'].includes(task.status))fail('This task is not open for submissions.',409);
 if(!task.assigned)fail('You are no longer assigned to this project.',403);
 const identity=commentIdentity(task,data.username,prior);
 if(votingTask(task)){
  if(prior&&identity.key!==prior.account_key)fail('Keep the original Instagram ID when correcting voting proof.',409);
  if(await get(`SELECT s.id FROM engagement_submissions s JOIN engagement_tasks t ON t.id=s.task
   WHERE t.task_key=? AND t.campaign=? AND s.account_key=? AND s.id<>? LIMIT 1`,task.task_key,task.campaign,identity.key,prior?.id??-1))
   fail('This Instagram ID already has a voting proof for this task.',409);
 }else if(!editing&&Number(task.submissions_used)>=task.submission_limit)fail('You have used all submissions for this task.',409);
 await checkUsernameSlot(task,identity.key,prior?.id);
 const uploadTask=data.preparedProof?.task;
 if(uploadTask&&(identity.key!==data.preparedProof.accountKey||prior?.status!==data.preparedProof.previousStatus||prior?.evidence_hash!==data.preparedProof.previousHash)){
  fail('The account or proof changed during upload. Refresh and check your submission.',409);
 }
 if(uploadTask&&(task.task_key!==uploadTask.task_key||task.assigned_comments!==uploadTask.assigned_comments||task.portal!==uploadTask.portal||task.target_url!==uploadTask.target_url||proofMode(task)!==proofMode(uploadTask))){
  fail('The task changed during upload. Refresh and check the post before submitting.',409);
 }
 if(!editing)await validateAssignedComment(task,data.assignedComment);
 return {task,prior,identity};
}

// Share the workspace projection so the save response never exposes storage credentials or private URLs.
const proofQuery=`SELECT CASE WHEN t.task_key LIKE 'vote-%' THEN s.awarded_paise END AS voting_paise,s.assigned_comment,s.id,s.task,s.format,s.username,s.comment_text,s.ocr_review,s.ai_scan,
 COALESCE(s.link,CASE WHEN s.format='link' THEN s.evidence END) AS evidence,s.link,s.evidence_hash,s.status,s.feedback,s.created,s.correction_until,
 t.task_key,t.deleted AS task_deleted,t.urgent_deadline,t.campaign,t.member,t.title,t.portal,t.target_url,t.due,t.submission_mode,
 t.status AS task_status,u.name,c.title AS "campaignTitle",
 EXISTS(SELECT 1 FROM engagement_submissions d JOIN engagement_tasks dt ON d.task=dt.id
  WHERE dt.task_key=t.task_key AND (d.evidence_hash IN (s.evidence_hash,s.image_hash) OR d.image_hash IN (s.evidence_hash,s.image_hash)) AND d.id<>s.id AND dt.member<>t.member) AS duplicate
 FROM engagement_submissions s JOIN engagement_tasks t ON s.task=t.id JOIN campaigns c ON t.campaign=c.id JOIN users u ON t.member=u.id `;

async function savedProof(task,id,prior){
 const proof=await get(proofQuery+'WHERE s.id=? AND t.member=?',id,task.member);
 if(prior?.account_key&&prior.account_key!==accountKey(proof.username)){
  return {ok:true,proof,commentAccounts:await commentOptions(db,task.member)};
 }
 const accountUsage=Number(task.comments_used)+(prior?.account_key?0:1);
 return {ok:true,proof,accountUsage};
}

const mutations = {
 subAdmin:acl.save,
 recordTransaction(data,user){return recordTransaction(db,user,data,indiaDay());},
 voidTransaction(data,user){return voidTransaction(db,user,data,indiaDay());},
 saveProfile(data,user){return saveProfile(db,user,data);},
 async setSalaryClaims(data,user){
  if(!acl.isOwner(user))fail('Owner access required.',403);
  if(!['on','off'].includes(data.mode))fail('Choose On or Off.');
  if(data.mode==='off')await run("INSERT INTO studio_settings(name) VALUES('salary_claims_paused') ON CONFLICT DO NOTHING");
  else await run("DELETE FROM studio_settings WHERE name='salary_claims_paused'");
 },
 async claimSalary(data,user){
  if(await claimsPaused(db))fail('Salary claims are paused. Please try again later.',409);
  const month=data.month;
  if(typeof month!=='string'||!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))fail('Choose a valid salary month.');
  if(month>lastClosed(indiaDay()))fail('Claims open on the 2nd of the following month (IST).',409);
  if(await get('SELECT claim_id FROM salary_claim_months WHERE member=? AND month=?',user.id,month))fail('This month has already been claimed.',409);
  const row=await get('SELECT approved,paise FROM salary_months WHERE member=? AND month=?',user.id,month);
  if(!row||Number(row.approved)<1||!Number.isSafeInteger(Number(row.paise))||Number(row.paise)<=0)fail('This month has no approved submissions to claim.',409);
  if(data.expectedPaise!=null&&Number(data.expectedPaise)!==Number(row.paise))fail('Earnings changed. Refresh before claiming.',409);
  const id=randomBytes(12).toString('hex');
  await run('INSERT INTO salary_claims(claim_id,member,claimed_on,status,bank,holder,account_number,ifsc,branch) VALUES(?,?,?,?,?,?,?,?,?)',id,user.id,indiaDay(),'In progress','','','','','');
  await run('INSERT INTO salary_preferences(claim_id,preference,qr) VALUES(?,?,?)',id,data.preference,data.qr??null);
  await run('INSERT INTO salary_claim_months(member,month,claim_id,approved,paise) VALUES(?,?,?,?,?)',user.id,month,id,row.approved,row.paise);
  await notices.enqueue(user.id,'salary','Salary claim received','Your '+month+' claim is pending payment.',{destination:'salary'});
 },
 async archivedClaim(data){
  const user=await get("SELECT id FROM users WHERE id=? AND role='team' AND archived_at IS NOT NULL",Number(data.member));
  if(!user)fail('Select an archived member.',409);
  await mutations.claimSalary({...data,reuse:null},user);
 },
 async salaryReminder(data){
  const member=Number(data.member);
  if(!Number.isSafeInteger(member)||member<1||typeof data.month!=='string')fail('Select a member and month.');
  await remind(db,notices,indiaDay(),member,data.month);
 },
 async markSalaryPaid(data,user){
  await recordPayments(db,notices,user,data.payments,indiaDay());
 },

 async members(data) {
  const email=emailField(data.email);
  if(admins.has(email)||await get('SELECT email FROM admin_grants WHERE email=?',email))fail('This email has Admin access. Use a different Google account to grant Team access.',409);
  if(await get('SELECT id FROM users WHERE email=?',email))fail('This email is already linked to a workspace account.',409);
  if(data.member){
   const existing=await get("SELECT id FROM users WHERE role='team' AND email IS NULL AND archived_at IS NULL AND id=?",Number(data.member));
   if(!existing)fail('Choose an existing team member without a Google email.');
   await run('UPDATE users SET email=? WHERE id=?',email,existing.id);
  }else{
   const name=field(data.name,'Name',60);
   await run("INSERT INTO users(name,role,password,email) VALUES(?,'team','',?)",name,email);
  }
 },
 async memberAccess(data) {
  if(typeof data.active!=='boolean')fail('Choose an access status.');
  const member=await get("SELECT id,email,archived_at FROM users WHERE id=? AND role='team'",Number(data.member));
  if(!member)fail('Team member unavailable.',404);
  if(member.archived_at&&data.active)fail('Archived members cannot be granted access.',409);
  if(data.active&&!member.email)fail('Link a Google email before restoring access.',409);
  await run('UPDATE users SET active=? WHERE id=?',Number(data.active),member.id);
  if(!data.active){
   await run('DELETE FROM oauth_sessions WHERE "user"=?',member.id);
   await run('DELETE FROM pr_push_devices WHERE member=?',member.id);
  }
 },
 deleteMember(data){
  return deleteMember(db,data);
 },
 restoreMember(data){return restoreMember(db,data);},
 archiveMember(data){
  return archiveMember(db,data);
 },
 async teamGroup(data) {
  const name=field(data.name,'Group name',60);
  const members=[...new Set((Array.isArray(data.members)?data.members:[]).map(Number))];
  if(!members.length||members.some(id=>!Number.isSafeInteger(id)||id<1))fail('Add at least one team member to this group.');
  const duplicate=await get('SELECT id FROM team_groups WHERE lower(name)=lower(?) AND id<>?',name,Number(data.groupId)||0);
  if(duplicate)fail('A group with this name already exists.',409);
  let groupId=Number(data.groupId);
  if(groupId){
   if(!await get('SELECT id FROM team_groups WHERE id=?',groupId))fail('Group unavailable.',404);
   await run('UPDATE team_groups SET name=? WHERE id=?',name,groupId);
   await run('DELETE FROM team_group_members WHERE group_id=? AND member IN (SELECT id FROM users WHERE active=1)',groupId);
  }else{
   groupId=(await get('INSERT INTO team_groups(name) VALUES(?) RETURNING id',name)).id;
  }
  for(const memberId of members){
   if(!await get("SELECT id FROM users WHERE id=? AND role='team' AND active=1",memberId))fail('Choose active team members.');
   const owner=await get('SELECT g.name FROM team_group_members gm JOIN team_groups g ON g.id=gm.group_id WHERE gm.member=? AND gm.group_id<>?',memberId,groupId);
   if(owner)fail('A selected member already belongs to '+owner.name+'. Remove them from that team first.',409);
   await run('INSERT INTO team_group_members(group_id,member) VALUES(?,?)',groupId,memberId);
  }
 },
 async deleteTeamGroup(data) {
  const groupId=Number(data.groupId);
  if(!await get('SELECT id FROM team_groups WHERE id=?',groupId))fail('Group unavailable.',404);
  await run('DELETE FROM team_group_members WHERE group_id=?',groupId);
  await run('DELETE FROM team_groups WHERE id=?',groupId);
 },
 async campaigns(data) {
  validateProjectDates(data.start,data.end,indiaDay());
  const project=await get('INSERT INTO campaigns(client,title,brief) VALUES(?,?,?) RETURNING id','',field(data.title,'Project'),field(data.brief,'Brief',3000));
  if(data.taskBased!==true&&data.taskBased!=='true')await savePlatforms(project.id,data.portalLimits);
  await run('UPDATE campaigns SET platform_plan=?,start_date=?,end_date=? WHERE id=?',(data.taskBased===true||data.taskBased==='true')?0:1,data.start,data.end,project.id);
  if(data.members?.length)await addProjectMembers({campaign:project.id,members:data.members});
  const taskBased=data.taskBased===true||data.taskBased==='true';
  await run('UPDATE campaigns SET duration_target=?,working_days=?,task_based=?,pay_paise=? WHERE id=?',null,null,taskBased?1:0,taskBased?payRate(data.projectPay):null,project.id);
  await allocateRoster(project.id,data.memberPlatforms);
  await validateDurationStaffing(project.id);
 },
 async campaignStatus(data){
  await run('UPDATE campaigns SET stopped=? WHERE id=? AND task_based=1',data.stop==='1'?1:0,Number(data.campaign));
 },
 async editProject(data){
  const id=Number(data.campaign);
  const project=await get('SELECT duration_target,start_date,end_date,task_based,pay_paise FROM campaigns WHERE id=?',id);
  if(!project)fail('Project unavailable.',404);
  await run('UPDATE campaigns SET working_days=NULL WHERE id=?',id);
  const taskBased=data.taskBased===true||data.taskBased==='true';
  await run('DELETE FROM monthly_targets WHERE campaign=? AND month=?',id,data.month);
  await run('UPDATE campaigns SET duration_target=NULL,task_based=?,pay_paise=? WHERE id=?',taskBased?1:0,data.keepPay?project.pay_paise:taskBased?payRate(data.projectPay):null,id);
  if(!taskBased)await savePlatforms(id,data.portalLimits);
  await run('UPDATE campaigns SET platform_plan=? WHERE id=?',taskBased?0:1,id);
  for(const member of new Set(data.removeMembers||[])){
   const pending=await get("SELECT id FROM tasks WHERE campaign=? AND member=? AND status IN ('Submitted','Changes requested') LIMIT 1",id,Number(member));
   if(pending)fail('Finish reviewing this member�s pending links before removing them.',409);
   await run('DELETE FROM project_members WHERE campaign=? AND member=?',id,Number(member));
  }
  if(data.members?.length)await addProjectMembers(data);
  await allocateRoster(id,data.memberPlatforms);
  await validateDurationStaffing(id);
 },
 engagementTask(data){
  return saveEngagementTask(data);
 },
 editEngagementTask(data){
  return saveEngagementTask(data,field(data.taskKey,'Task'));
 },
 async changeTaskState(data){
  const project=Number(data.campaign);
  const key=field(data.taskKey,'Task');
  const {from,to}=data;
  if(!Number.isSafeInteger(project)||project<1)fail('Select a project.');
  if(!['Active','Paused'].includes(from)||!(to==='Stopped'||to===(from==='Active'?'Paused':'Active')))fail('Invalid task state change.');
  const result=await run('UPDATE engagement_tasks SET task_state=? WHERE campaign=? AND task_key=? AND deleted=0 AND task_state=?',to,project,key,from);
  if(!result.changes)fail('The task changed. Refresh the project and try again.',409);
  for(const row of await all('SELECT id FROM engagement_tasks WHERE campaign=? AND task_key=? AND deleted=0',project,key))await notices.taskEvent('post',row.id,'updated','Task '+(to==='Active'?'resumed':to.toLowerCase()));
  return {taskKey:key};
 },
 async deleteEngagementTask(data){
  const project=Number(data.campaign);
  const key=field(data.taskKey,'Task');
  if(!Number.isSafeInteger(project)||project<1)fail('Select a project.');
  // Keep proof records and their original task details for reviews, exports and salary.
  const result=await run('UPDATE engagement_tasks SET deleted=1 WHERE campaign=? AND task_key=? AND deleted=0',project,key);
  if(!result.changes)fail('This task is no longer available. Refresh the project.',404);
  for(const row of await all('SELECT id FROM engagement_tasks WHERE campaign=? AND task_key=? AND deleted=1',project,key))await notices.taskEvent('post',row.id,'cancelled','Task cancelled');
  return {taskKey:key};
 },
 async submitEngagement(data,user){
  const {task,identity}=await checkComment(data,user,false);
  const proof=data.preparedProof;
  const inserted=await get('INSERT INTO engagement_submissions(task,format,evidence,evidence_hash,link,cloud_id,image_hash,username,account_key,comment_text,ocr_review,ai_scan,assigned_comment) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id',task.id,proof.format,proof.evidence,proof.evidenceHash,proof.link,proof.cloudId,proof.imageHash,identity.username,identity.key,proof.comment,proof.review,proof.scan,task.assigned_comments?data.assignedComment:null);
  await run("UPDATE engagement_tasks SET status='Submitted' WHERE id=?",task.id);
  if(votingTask(task))await run(`UPDATE engagement_tasks SET submission_limit=(SELECT COUNT(*) FROM engagement_submissions WHERE task=?)
   WHERE id=? AND submission_limit<(SELECT COUNT(*) FROM engagement_submissions WHERE task=?)`,task.id,task.id,task.id);
  return savedProof(task,inserted.id);
 },
 async editEngagement(data,user){
  const {task,identity,prior:submission}=await checkComment(data,user,true);
  const proof=data.preparedProof;
  await run("UPDATE engagement_submissions SET format=?,evidence=?,evidence_hash=?,link=?,cloud_id=?,image_hash=?,username=?,account_key=?,comment_text=?,ocr_review=?,ai_scan=?,status='Submitted',feedback='',correction_until=NULL WHERE id=?",proof.format,proof.evidence,proof.evidenceHash,proof.link,proof.cloudId,proof.imageHash,identity.username,identity.key,proof.comment,proof.review,proof.scan,submission.id);
  if(submission.cloud_id&&submission.cloud_id!==proof.cloudId)await enqueueCleanup(submission.cloud_id);
  await run("UPDATE engagement_tasks SET status='Submitted' WHERE id=? AND ?=(SELECT MAX(id) FROM engagement_submissions WHERE task=?)",submission.task,submission.id,submission.task);
  return savedProof(task,submission.id,submission);
 },
 async deleteEngagement(data,user){
  const proof=await get('SELECT s.*,t.task_key FROM engagement_submissions s JOIN engagement_tasks t ON t.id=s.task WHERE s.id=? AND t.member=?',Number(data.submission),user.id);
  if(!proof)fail('Task submission unavailable.',404);
  if(data.proofHash&&data.proofHash!==proof.evidence_hash)fail('The proof changed. Refresh and try again.',409);
  if(votingTask(proof))fail('Voting proofs cannot be deleted. Edit your submission instead.',409);
  if(proof.status==='Approved')fail('Approved submissions cannot be deleted.',409);
  await run('DELETE FROM engagement_submissions WHERE id=?',proof.id);
  if(proof.cloud_id)await enqueueCleanup(proof.cloud_id);
  const latest=await get('SELECT status FROM engagement_submissions WHERE task=? ORDER BY id DESC LIMIT 1',proof.task);
  await run('UPDATE engagement_tasks SET status=? WHERE id=?',latest?.status||'Assigned',proof.task);
 },
 async reviewEngagement(data){
  const submission=await get(`SELECT s.assigned_comment,s.id,s.task,s.status,s.created,s.evidence_hash,s.approved_month,s.awarded_paise,s.account_key,
   t.member,t.deleted,t.task_key,COALESCE(t.pay_paise,c.pay_paise,250) AS pay_paise
   FROM engagement_submissions s JOIN engagement_tasks t ON t.id=s.task JOIN campaigns c ON c.id=t.campaign
   WHERE s.id=?`,Number(data.submission));
  if(!submission)fail('Task submission unavailable.',404);
  if(data.previousStatus&&submission.status!==data.previousStatus)fail('This proof has already been reviewed. Refresh to see its current status.',409);
  if(data.proofHash&&data.proofHash!==submission.evidence_hash)fail('The proof changed. Refresh and review the current proof.',409);
  if(!['Approved','Changes requested','Rejected'].includes(data.status))fail('Choose a review decision.');
  if(data.status===submission.status)fail('Choose a different status.',409);
  if(submission.status==='Rejected'&&!votingTask(submission)){
   const task=await get('SELECT * FROM engagement_tasks WHERE id=?',submission.task);
   await validateAssignedComment(task,submission.assigned_comment);
   await checkUsernameSlot(task,submission.account_key);
   // A retry may already occupy the released member or shared account slot.
   const limits=await get("SELECT t.portal,t.submission_limit,t.comments_per_id,(SELECT COUNT(*) FROM engagement_submissions s WHERE s.task=t.id AND s.status<>'Rejected') AS used,(SELECT COUNT(*) FROM engagement_submissions s JOIN engagement_tasks o ON o.id=s.task WHERE o.campaign=t.campaign AND o.task_key=t.task_key AND o.portal=t.portal AND s.account_key=? AND s.status<>'Rejected') AS account_used FROM engagement_tasks t WHERE t.id=?",submission.account_key,submission.task);
   if(Number(limits.used)>=limits.submission_limit||(limits.portal==='Instagram'&&Number(limits.account_used)>=limits.comments_per_id))fail('This slot has already been used. Review the new submission instead.',409);
  }
  const feedback=data.status==='Approved'?'':field(data.feedback,'Feedback',1500);
  if(submission.deleted&&data.status==='Changes requested')fail('Members cannot revise proofs for a deleted task.',409);
  let awarded=submission.status==='Approved'?(submission.awarded_paise??250):submission.pay_paise;
  if(votingTask(submission)&&data.status==='Approved'){
   if(!['string','number'].includes(typeof data.approvalAmount)||!/^(?:[1-9]|1[0-5])$/.test(String(data.approvalAmount)))
    fail('Enter a whole amount from ₹1 to ₹15 for voting proof.');
   awarded=Number(data.approvalAmount)*100;
  }
  const payrollMonth=await reviseApproval(submission.member,submission.status,data.status,submission.approved_month,submission.created,awarded);
  const correctionUntil=correctionDeadline(data.status);
  await run('UPDATE engagement_submissions SET status=?,feedback=?,approved_month=?,awarded_paise=?,correction_until=? WHERE id=?',data.status,feedback,data.status==='Approved'?payrollMonth:null,data.status==='Approved'?awarded:null,correctionUntil,submission.id);
  const latest=await get('UPDATE engagement_tasks SET status=(SELECT status FROM engagement_submissions WHERE task=? ORDER BY id DESC LIMIT 1) WHERE id=? RETURNING status',submission.task,submission.task);
  await notices.taskEvent('post',submission.task,'review','Submission '+data.status.toLowerCase());
  return {ok:true,review:{id:submission.id,task:submission.task,status:data.status,feedback,...(votingTask(submission)?{voting_paise:data.status==='Approved'?awarded:null}:{}),...(correctionUntil?{correction_until:correctionUntil}:{}),taskStatus:latest.status}};
 }, async deleteProject(data){
  const id=Number(data.campaign);
  const project=await get('SELECT title,demo FROM campaigns WHERE id=?',id);
  if(!project)fail('Project unavailable.',404);
  if(data.confirmation!==project.title)fail('Type the project name to confirm deletion.');
  if(project.demo)await run("INSERT INTO studio_settings(name) VALUES('demo_deleted') ON CONFLICT DO NOTHING");
  await run('DELETE FROM submissions WHERE task IN (SELECT id FROM tasks WHERE campaign=?)',id);
  await run('INSERT INTO proof_cleanup(public_id) SELECT cloud_id FROM engagement_submissions WHERE cloud_id IS NOT NULL AND task IN (SELECT id FROM engagement_tasks WHERE campaign=?) ON CONFLICT DO NOTHING',id);
  await run('DELETE FROM engagement_submissions WHERE task IN (SELECT id FROM engagement_tasks WHERE campaign=?)',id);
  await run('DELETE FROM engagement_tasks WHERE campaign=?',id);
  for(const table of ['tasks','project_members','link_drafts','portal_limits','monthly_targets']){
   await run('DELETE FROM '+table+' WHERE campaign=?',id);
  }
  await run('DELETE FROM campaigns WHERE id=?',id);
 },
 async monthlyTarget(data){
  const month=indiaDay().slice(0,7);
  if(data.month!==month)fail('The month has changed. Refresh the project first.',409);
  const project=await get('SELECT id FROM campaigns WHERE id=?',Number(data.campaign));
  if(!project)fail('Project unavailable.',404);
  if(data.target===''){
   await run('DELETE FROM monthly_targets WHERE campaign=? AND month=?',project.id,month);
   return;
  }
  const target=Number(data.target);
  if(!Number.isSafeInteger(target)||target<1||target>1000000)fail('Enter a monthly target between 1 and 1,000,000 links.');
  await run('INSERT INTO monthly_targets(campaign,month,target) VALUES(?,?,?) ON CONFLICT(campaign,month) DO UPDATE SET target=excluded.target',project.id,month,target);
 },
 async urgentTask(data){
  const project=Number(data.campaign);
  await requireRunning(project);
  let members=await all('SELECT p.member FROM project_members p JOIN users u ON u.id=p.member WHERE p.campaign=? AND u.active=1',project);
  if(data.members!==undefined){
   if(!Array.isArray(data.members)||!data.members.length)fail('Select at least one project member.');
   const selected=new Set(data.members.map(Number));
   members=members.filter(row=>selected.has(row.member));
   if(members.length!==selected.size)fail('Choose active members assigned to this project.');
  }
  if(!members.length)fail('Add an active project member first.');
  if(data.kind==='post'){
   return saveEngagementTask({...data,campaign:project,due:data.deadline?.slice(0,10),urgentDeadline:data.deadline,members:members.map(row=>row.member)},null,true);
  }
  if(data.kind && data.kind!=='link')fail('Choose a link or post task.');
  const title=field(data.title,'Client instructions',1500);
  const portal=field(data.portal,'Platform');
  if(!Object.hasOwn(portals,portal))fail('Choose a supported platform.');
  const window=hourWindow(data);
  if(window){
   const projectDates=await get('SELECT start_date,end_date FROM campaigns WHERE id=?',project);
   if((projectDates.start_date&&window.start_date<projectDates.start_date)||(projectDates.end_date&&window.end_date>projectDates.end_date))fail('The hours must fit within the project dates.');
  }
  const deadline=window?.urgent_deadline||field(data.deadline,'Deadline');
  const time=Date.parse(deadline+':00+05:30');
  if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(deadline)||!Number.isFinite(time)||new Date(time+indiaOffset).toISOString().slice(0,16)!==deadline||(!window&&time<=Date.now()))fail('Choose a future deadline in India time.');
  let assigned=0;
  for(const {member} of members){
   const allocation=await durationAllocation(project,member);
   if(allocation && allocation.occupied>=allocation.share)continue;
   assigned++;
   const inserted=await get('INSERT INTO tasks(campaign,member,title,portal,due,urgent_deadline,expires_at,assigned_on) VALUES(?,?,?,?,?,?,?,?) RETURNING id',project,member,title,portal,deadline.slice(0,10),deadline,window?.expires_at??null,indiaDay());
   await notices.taskEvent('link',inserted.id,'assigned','New urgent task assigned');
  }
  if(!assigned)fail('Every project member has already submitted their allocation.',409);
 },
 async tasks(data) {
  const member = await get("SELECT id FROM users WHERE id=? AND role='team' AND active=1",Number(data.member));
  if (!member || !await get('SELECT id FROM campaigns WHERE id=?',Number(data.campaign))) fail('Choose a campaign and team member.');
  if(!await get('SELECT member FROM project_members WHERE campaign=? AND member=?',Number(data.campaign),member.id))fail('Add this member to the project first.');
  const platforms = [...new Set(Array.isArray(data.platforms) ? data.platforms : [data.portal])];
  const allocation=await durationAllocation(Number(data.campaign),member.id);
  if(allocation && allocation.occupied>=allocation.share)fail('This member has submitted their full project allocation.',409);
  if(!platforms.length || platforms.some(portal=>typeof portal!=='string'||!Object.hasOwn(portals,portal)))fail('Choose at least one platform.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data.due) || !Number.isFinite(Date.parse(data.due)) || new Date(data.due).toISOString().slice(0,10)!==data.due) fail('Choose a valid due date.');
  const title=field(data.title,'Task instructions',1500);
  const plan=await get('SELECT platform_plan FROM campaigns WHERE id=?',Number(data.campaign));
  for(const portal of platforms){
   if(plan.platform_plan && !await get('SELECT portal FROM portal_limits WHERE campaign=? AND portal=?',Number(data.campaign),portal))fail('Choose a project platform.');
   if(!plan.platform_plan && data.portalLimits && Object.hasOwn(data.portalLimits,portal)){
    const value=data.portalLimits[portal];
    if(value==='')await run('DELETE FROM portal_limits WHERE campaign=? AND portal=?',Number(data.campaign),portal);
    else await run('INSERT INTO portal_limits(campaign,portal,daily_limit) VALUES(?,?,?) ON CONFLICT(campaign,portal) DO UPDATE SET daily_limit=excluded.daily_limit',Number(data.campaign),portal,dailyLimit(value));
   }
   const inserted=await get('INSERT INTO tasks(campaign,member,title,portal,due,assigned_on) VALUES(?,?,?,?,?,?) RETURNING id',Number(data.campaign),member.id,title,portal,data.due,indiaDay());
   await notices.taskEvent('link',inserted.id,'assigned','New task assigned');
  }
 },
 async submit(data,user) {
  const task = await get('SELECT * FROM tasks WHERE id=? AND member=?',Number(data.task),user.id);
  if (!task) fail('Task unavailable.',404);
  if(task.status==='Changes requested'){
   const prior=await get('SELECT id FROM submissions WHERE task=? ORDER BY id DESC LIMIT 1',task.id);
   if(!prior)fail('Submission unavailable.',404);
   return mutations.editLink({submission:prior.id,link:data.link},user);
  }
  if(expired(task)||Date.now()>=taskWindowEnd(task))fail('This task has expired.',409);
  await requireRunning(task.campaign);
  if (!['Assigned','Changes requested'].includes(task.status)) fail('This task is not open for submissions.',409);
  const allocation=await durationAllocation(task.campaign,user.id);
  if(allocation && !task.urgent_deadline && task.status==='Assigned'){
   if(indiaDay()<allocation.start_date||indiaDay()>allocation.end_date)fail('This project is outside its submission dates.',409);
   if(allocation.occupied>=allocation.share)fail('You have submitted your full project allocation.',409);
   if(!await scheduledRemaining(task.campaign,user.id,allocation))fail('Your available project work for today is complete. More links are scheduled across the project duration.',409);
  }
  const cap=await get('SELECT daily_limit FROM portal_limits WHERE campaign=? AND portal=?',task.campaign,task.portal);
  const plan=await get('SELECT platform_plan,start_date,end_date FROM campaigns WHERE id=?',task.campaign);
  if((plan.start_date&&indiaDay()<plan.start_date)||(plan.end_date&&indiaDay()>plan.end_date))fail('This project is outside its submission window.',409);
  const membership=await get('SELECT platforms FROM project_members WHERE campaign=? AND member=?',task.campaign,user.id);
  if(!membership)fail("You are no longer assigned to this project.",403);
  if(!task.urgent_deadline&&membership?.platforms&&!JSON.parse(membership.platforms).includes(task.portal))fail('This platform is not assigned to you on this project.',403);
  if(!task.urgent_deadline && plan.platform_plan && !cap)fail('This platform is outside the project plan.');
  if(cap && await projectUsage(task.campaign,task.portal,plan.platform_plan?user.id:null)>=cap.daily_limit)fail(task.portal+' has reached its daily portal limit.',409);
  const link = field(data.link,'Live URL',1800);
  const canonical = canonicalize(link,task.portal);
  await checkDuplicate(canonical);
  const summary = '';
  await run("INSERT INTO submissions(task,link,canonical,summary) VALUES(?,?,?,?)",task.id,link,canonical,summary);
  await run("UPDATE tasks SET status='Submitted' WHERE id=?",task.id);
 },
 async submitProject(data,user) {
  let task=await get("SELECT id FROM tasks t WHERE campaign=? AND member=? AND portal=? AND urgent_deadline IS NULL AND status IN ('Assigned','Changes requested') AND (due>=? OR (status='Changes requested' AND EXISTS(SELECT 1 FROM submissions s WHERE s.task=t.id AND s.status='Changes requested' AND s.correction_until>?))) ORDER BY CASE status WHEN 'Changes requested' THEN 0 ELSE 1 END,due,id LIMIT 1",Number(data.project),user.id,field(data.portal,'Portal'),indiaDay(),Date.now());
  if(!task && await get('SELECT c.id FROM campaigns c JOIN project_members m ON m.campaign=c.id JOIN portal_limits p ON p.campaign=c.id WHERE c.id=? AND c.platform_plan=1 AND m.member=? AND p.portal=?',Number(data.project),user.id,data.portal)){
   task=await get('INSERT INTO tasks(campaign,member,title,portal,due) VALUES(?,?,?,?,?) RETURNING id',Number(data.project),user.id,'Monthly platform submission',data.portal,indiaDay());
  }
  if(!task)fail('There is no open assignment for this portal in your project.',409);
  await mutations.submit({task:task.id,link:data.link},user);
 },
 async editLink(data,user) {
  const submission=await get('SELECT s.id,s.task,s.status,s.correction_until,t.status AS task_status,t.portal,t.campaign,t.urgent_deadline,t.expires_at,t.due,c.stopped,c.end_date AS project_end,EXISTS(SELECT 1 FROM project_members m WHERE m.campaign=t.campaign AND m.member=t.member) AS assigned FROM submissions s JOIN tasks t ON t.id=s.task JOIN campaigns c ON c.id=t.campaign WHERE s.id=? AND t.member=?',Number(data.submission),user.id);
  if(!submission)fail('Submission unavailable.',404);
  if(submission.stopped||!submission.assigned)fail('This project is no longer open for submissions.',409);
  if((expired(submission)||Date.now()>=taskWindowEnd(submission))&&!correctionOpen(submission))fail('This task has expired.',409);
  if(!['Submitted','Changes requested','Rejected'].includes(submission.status)||submission.task_status!==submission.status)fail('This submission is no longer editable.',409);
  const latest=await get('SELECT id FROM submissions WHERE task=? ORDER BY id DESC LIMIT 1',submission.task);
  if(submission.status==='Rejected'){
   const project=await get('SELECT c.stopped,c.start_date,c.end_date FROM campaigns c JOIN project_members m ON m.campaign=c.id WHERE c.id=? AND m.member=?',submission.campaign,user.id);
   if(!project||project.stopped||project.start_date>indiaDay()||(project.end_date&&project.end_date<indiaDay()))fail('This project is no longer open for submissions.',409);
   const plan=await durationAllocation(submission.campaign,user.id);
   if(!submission.urgent_deadline&&plan&&plan.occupied>=plan.share)fail('You have submitted your full project allocation.',409);
  }
  if(latest.id!==submission.id)fail('A newer submission already exists for this assignment.',409);
  const link=field(data.link,'Live URL',1800);
  const canonical=canonicalize(link,submission.portal);
  await checkDuplicate(canonical,submission.id);
  await run("UPDATE submissions SET link=?,canonical=?,status='Submitted',feedback='',correction_until=NULL WHERE id=?",link,canonical,submission.id);
  if(submission.status!=='Submitted')await run("UPDATE tasks SET status='Submitted' WHERE id=?",submission.task);
 },
 async saveDraft(data,user){
  const project=Number(data.project);
  if(!await get('SELECT member FROM project_members WHERE member=? AND campaign=? LIMIT 1',user.id,project))fail('Project unavailable.',404);
  if(!Array.isArray(data.rows)||data.rows.length>20||data.rows.some(r=>!r||typeof r.link!=='string'||r.link.length>1800||!(r.portal===''||Object.hasOwn(portals,r.portal))))fail('Invalid draft rows.');
  if(data.rows.length)await run('INSERT INTO link_drafts(member,campaign,contents) VALUES(?,?,?) ON CONFLICT(member,campaign) DO UPDATE SET contents=excluded.contents',user.id,project,JSON.stringify(data.rows));
  else await run('DELETE FROM link_drafts WHERE member=? AND campaign=?',user.id,project);
 },
 async submitBatch(data,user) {
  if(!Array.isArray(data.rows)||!data.rows.length||data.rows.length>20)fail('Submit between 1 and 20 links.');
  if(data.project){
   const firstRow=new Map();
   for(const [index,row] of data.rows.entries()){
    if(!row || !Object.hasOwn(portals,row.portal))fail('Row '+(index+1)+': Choose a valid platform.');
    let key;
    try { key=canonicalize(row.link,row.portal); }
    catch(error){if(error.status)fail('Row '+(index+1)+': '+error.message,error.status);throw error;}
    if(firstRow.has(key))fail('Row '+(index+1)+' repeats the link in row '+firstRow.get(key)+'. Remove or replace it.',409);
    firstRow.set(key,index+1);
   }
  }
  for(const [index,row] of data.rows.entries()){
   if(!row || typeof row!=='object')fail('Invalid submission row.');
   try {
    if(data.project)await mutations.submitProject({project:data.project,portal:row.portal,link:row.link},user);
    else await mutations.submit(row,user);
   }
   catch(error){if(error.status)fail('Row '+(index+1)+': '+error.message,error.status);throw error;}
  }
  if(data.project)await run('DELETE FROM link_drafts WHERE member=? AND campaign=?',user.id,Number(data.project));
 },
 async review(data) {
  const submission = await get('SELECT s.id,s.task,s.status,s.created,s.approved_month,s.link,t.member FROM submissions s JOIN tasks t ON t.id=s.task WHERE s.id=?',Number(data.submission));
  if (!submission) fail('Submission unavailable.',404);
  if((data.previousStatus&&submission.status!==data.previousStatus)||(data.previousLink&&submission.link!==data.previousLink))fail('This submission changed. Refresh before reviewing it.',409);
  if (!['Approved','Changes requested','Rejected'].includes(data.status)) fail('Choose a review decision.');
  if (data.status===submission.status) fail('Choose a different status.',409);
  const feedback = data.status === 'Approved' ? '' : field(data.feedback,'Feedback',1500);
  const payrollMonth=await reviseApproval(submission.member,submission.status,data.status,submission.approved_month,submission.created);
  const correctionUntil=correctionDeadline(data.status);
  await run('UPDATE submissions SET status=?,feedback=?,approved_month=?,correction_until=? WHERE id=?',data.status,feedback,data.status==='Approved'?payrollMonth:null,correctionUntil,submission.id);
  await run('UPDATE tasks SET status=? WHERE id=?',data.status,submission.task);
  await notices.taskEvent('link',submission.task,'review','Submission '+data.status.toLowerCase());
  return {ok:true,review:{id:submission.id,task:submission.task,status:data.status,feedback,...(correctionUntil?{correction_until:correctionUntil}:{}),taskStatus:data.status}};
 },
};
const handleRequest = (async (req,res) => {
 res.setHeader('X-Content-Type-Options','nosniff');
 res.setHeader('Cross-Origin-Opener-Policy','same-origin-allow-popups');
 res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' https://www.gstatic.com https://apis.google.com; connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://www.googleapis.com; frame-src https://*.firebaseapp.com https://accounts.google.com"+(firebase.authDomain && /^[a-z0-9.-]+$/i.test(firebase.authDomain) ? ' https://'+firebase.authDomain : '')+"; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
 try {
  const path=new URL(req.url,'http://127.0.0.1').pathname;
  if(req.method==='GET'&&path==='/api/firebase-config')return json(res,200,{firebase:configured?firebase:null,temporaryPreview});
  if (req.method === 'GET' && path === '/health') {
   // The public workspace picker can wait for readiness without sending credentials.
   res.setHeader('Access-Control-Allow-Origin','*');
   if(process.env.RENDER_GIT_COMMIT)res.setHeader('X-Release',process.env.RENDER_GIT_COMMIT.slice(0,8));
   try {await get('SELECT 1');return json(res,200,readOnly?{ok:true,service:'pr',readOnly:true}:{ok:true});}
   catch{return json(res,503,{ok:false});}
  }
  if(!path.startsWith('/api/'))fail('Not found.',404);
  const routeURL=new URL(req.url,'http://127.0.0.1');
  const role=req.headers['x-pr-portal']??(path==='/api/engagement-evidence'?routeURL.searchParams.get('portal'):null);
  if(!['admin','team'].includes(role))fail('Open the Admin or Team portal to continue.',401);
  const cookieName='pr_session_'+role;
  const issueCookie=(value,ttl)=>res.setHeader('Set-Cookie',cookieName+'='+value+cookieFlags+'; Max-Age='+Math.floor(ttl/1000));
  const token=req.headers.cookie?.match(new RegExp('(?:^|;\\s*)'+cookieName+'=([a-f0-9]{64})(?:;|$)'))?.[1] ?? '';
  if(req.method==='POST'){
   if(!allowedOrigin(req.headers.origin,origin,hosted))fail('Use the dashboard origin.',403);
   if(path==='/api/login'){
    if(!configured)fail('Firebase Google sign-in is not configured.',503);
    const data=await body(req);
    if(data.role!==role)fail('Choose the matching sign-in portal.',403);
    const {email,uid}=await googleIdentity(field(data.idToken,'Firebase token',10000));
    const session=randomBytes(32).toString('hex');
    const now=Date.now();
    await db.transaction(async ()=>{
     let user=await get('SELECT id,role,active,firebase_uid FROM users WHERE email=?',email);
     const authorized=admins.has(email)||Boolean(await get('SELECT email FROM admin_grants WHERE email=?',email));
     if(data.role==='admin'&&authorized&&!user){
      await run("INSERT INTO users(name,role,password,email) VALUES(?,'admin','',?)",email,email);
      user=await get('SELECT id,role,active,firebase_uid FROM users WHERE email=?',email);
     }
     if(user?.role!==data.role || !user.active || (user.role==='admin')!==authorized){
      fail(data.role==='team' ? 'Ask an admin to grant Team access to this Google account.' : 'This Google account is not on the Admin access list.',403);
     }
     const linked=await get('SELECT id FROM users WHERE firebase_uid=?',uid);
     if((user.firebase_uid && user.firebase_uid!==uid)||(linked && linked.id!==user.id))fail('This Google identity is already linked to a different account.',403);
     if(!user.firebase_uid)await run('UPDATE users SET firebase_uid=? WHERE id=?',uid,user.id);
     await run('DELETE FROM oauth_sessions WHERE expires<=? OR token=?',now,sessionHash(token));
     await run('INSERT INTO oauth_sessions(token,"user",expires,absolute_expiry) VALUES(?,?,?,?)',sessionHash(session),user.id,now+sessionIdle,now+sessionLifetime);
    });
    issueCookie(session,sessionIdle);
    return json(res,200,{ok:true});
   }
  }
  const hash=sessionHash(token);
  const findSessionUser=()=>get('SELECT u.id,u.name,u.role,u.email,u.monthly_capacity,s.expires,s.absolute_expiry FROM users u JOIN oauth_sessions s ON s."user"=u.id WHERE s.token=? AND s.expires>? AND u.active=1 AND u.role=?',hash,Date.now(),role);
  const sessionUser=await findSessionUser();
  const {expires,absolute_expiry,...user}=sessionUser||{};
  if(!user?.email || (user.role==='team'&&admins.has(user.email)))fail('Sign in to continue.',401);
  if(path==='/api/admin-directory'&&!acl.isOwner(user))fail('Owner access required.',403);
  const grant=await acl.access(user);
  if(user.role==='admin'){
   user.owner=acl.isOwner(user);
   user.tabs=grant;
   permitted(grant,path.slice(5));
   if(path==='/api/subAdmin'&&!user.owner)fail('Owner access required.',403);
   if(path==='/api/admin-directory'&&req.method==='GET'){
    return json(res,200,await acl.directory());
   }
  }
  // Background refreshes do not count as activity. Limit renewal writes to once per hour.
  const activeRequest=req.headers['x-pr-activity']==='1'||req.method==='POST';
  const now=Date.now();
  if(activeRequest&&path!=='/api/logout'&&Number(expires)<=now+sessionIdle-3600000){
   const cap=Number(absolute_expiry??(now+sessionLifetime));
   const next=Math.min(now+sessionIdle,cap);
   if(next>Number(expires)){
    const updated=await run('UPDATE oauth_sessions SET expires=?,absolute_expiry=? WHERE token=? AND expires=? AND expires>?',next,cap,hash,expires,Date.now());
    if(updated.changes)issueCookie(token,next-now);
   }
  }
  if(req.method==='GET' && path==='/api/revision')return json(res,200,{...(await get('SELECT version FROM workspace_revision WHERE slot=1')),tabs:grant??undefined,today:indiaDay()});
  if(req.method==='GET' && path==='/api/engagement-evidence'){
   const id=Number(new URL(req.url,origin).searchParams.get('id'));
   const evidence=await get('SELECT s.evidence,s.cloud_id,t.member FROM engagement_submissions s JOIN engagement_tasks t ON t.id=s.task WHERE s.id=?',id);
   if(!evidence)fail('Evidence unavailable.',404);
   if(user.role!=='admin'&&evidence.member!==user.id)fail('Evidence unavailable.',404);
   if(evidence.cloud_id){res.writeHead(302,{Location:evidence.evidence,'Cache-Control':'private, no-store'});return res.end();}
   const match=evidence.evidence.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
   if(!match)fail('Evidence unavailable.',404);
   res.writeHead(200,{'Content-Type':'image/'+match[1],'Cache-Control':'private, max-age=300'});
   return res.end(Buffer.from(match[2],'base64'));
  }
  const admin = user.role === 'admin';
  if(path==='/api/notifications'){
   if(req.method==='GET'){
    if(admin)return json(res,200,await notices.adminStatus(routeURL.searchParams.get('type'),Number(routeURL.searchParams.get('task'))));
    return json(res,200,await notices.inbox(user));
   }
   if(req.method==='POST'){
    const data=await body(req);
    if(data.action==='testDevice'){
     const current=await findSessionUser();
     if(!current)fail('Your session ended. Sign in again.',401);
     return json(res,200,await notices.testDevice(current,data));
    }
    const result=await db.transaction(async()=>{
     const current=await findSessionUser();
     if(!current)fail('Your session ended. Sign in again.',401);
     if(admin){
      permitted(await acl.access(current),'notifications');
      let announcement;
      if(data.action==='general')announcement=await notices.general(data);
      else if(data.action==='remind')await notices.remindUnopened(data);
      else fail('Invalid notification action.',403);
      await run('UPDATE workspace_revision SET version=version+1 WHERE slot=1');
      await acl.audit(current,'notifications.'+data.action,data);
      return {ok:true,...announcement};
     }else if(['general','remind'].includes(data.action))fail('Admin access required.',403);
     else if(data.action==='register')await notices.register(current,data);
     else if(data.action==='read')return {...await notices.markRead(current,data.id),unread:await notices.unread(current.id)};
     else if(data.action==='open'){
      await notices.opened(current,data.type,Number(data.task));
      return {ok:true,unread:await notices.unread(current.id)};
     }else fail('Invalid notification action.');
     return {ok:true};
    });
    void notices.drain();
    return json(res,200,result);
   }
  }
  if(req.method==='GET'&&path==='/api/finance'){
   if(!admin)fail('Admin access required.',403);
   const campaign=routeURL.searchParams.get('project');
   return json(res,200,await db.transaction(()=>projectFinance(db,user,campaign,routeURL.searchParams.get('day'),routeURL.searchParams.get('month'))));
  }
  if(req.method==='GET'&&path==='/api/profile'){
   const profile=await readProfile(db,user,routeURL.searchParams.get('member'));
   if(grant&&!grant.includes('Social Accounts'))profile.accounts=[];
   if(admin)profile.taskStats=await memberTaskStats(db,profile.id,indiaDay());
   return json(res,200,profile);
  }
  if(path==='/api/salary-report'&&req.method==='POST'){
   const data=await body(req);
   const current=await findSessionUser();
   if(!current)fail('Sign in again.',401);
   if(admin)permitted(await acl.access(current),'salary-report');
   current.owner=acl.isOwner(current);
   const result=await salaryReport(db,current,data,indiaDay());
   if(admin&&['save','send','resend'].includes(data.mode))await acl.audit(current,'salary-report.'+data.mode,{member:data.id});
   res.setHeader('Cache-Control','private, no-store');
   return json(res,200,result);
  }
  if(path==='/api/team-mail'){
   if(!admin)fail('Admin access required.',403);
   if(req.method==='GET')return json(res,200,await mailHistory(db,Number(routeURL.searchParams.get('page')||0)));
   if(req.method==='POST'){
    const data=await body(req);
    const current=await findSessionUser();
    if(!current)fail('Your session ended. Sign in again.',401);
    permitted(await acl.access(current),'team-mail');
    const sent=await sendTeamMail(db,current,data);
    await acl.audit(current,'team-mail',{});
    return json(res,200,sent);
   }
  }
  if(req.method==='GET'&&path==='/api/member-report'){
   if(!admin)fail('Admin access required.',403);
   const params=new URL(req.url,origin).searchParams;
   const memberId=Number(params.get('member'));
   const projectId=params.has('project')?Number(params.get('project')):null;
   if(!Number.isSafeInteger(memberId)||memberId<1||projectId!==null&&(!Number.isSafeInteger(projectId)||projectId<1))fail('Choose a valid member and project.');
   const report=await db.transaction(async()=>{
    const member=await get("SELECT id,name,email FROM users WHERE id=? AND role='team'",memberId);
    if(!member)fail('Member unavailable.',404);
    const project=projectId===null?null:await get('SELECT id,title FROM campaigns WHERE id=?',projectId);
    if(projectId!==null&&!project)fail('Project unavailable.',404);
    const filter=projectId===null?'':' AND t.campaign=?';
    const args=projectId===null?[memberId]:[memberId,projectId];
    const links=await all('SELECT c.title AS project_title,t.id AS task_id,t.title,t.portal,t.due,t.status AS task_status,s.id AS submission_id,s.created,s.status,s.link,s.feedback,s.approved_month FROM tasks t JOIN campaigns c ON c.id=t.campaign LEFT JOIN submissions s ON s.task=t.id WHERE t.member=?'+filter+' ORDER BY t.campaign,t.id,s.id',...args);
    const posts=await all('SELECT c.title AS project_title,t.id AS task_id,t.title,t.portal,t.start_date,t.end_date,t.due,t.target_url,t.submission_mode,t.status AS task_status,COALESCE(t.pay_paise,c.pay_paise,250) AS effective_pay_paise,s.id AS submission_id,s.created,s.status,s.username,s.comment_text,s.link,s.format,s.evidence,s.feedback,s.approved_month,s.awarded_paise FROM engagement_tasks t JOIN campaigns c ON c.id=t.campaign LEFT JOIN engagement_submissions s ON s.task=t.id WHERE (t.deleted=0 OR s.id IS NOT NULL) AND t.member=?'+filter+' ORDER BY t.campaign,t.id,s.id',...args);
    return {member,project,links,posts};
   });
   const {memberWorkbook}=await import('./member-report.mjs');
   const file=await memberWorkbook({...report,today:indiaDay(),origin});
   res.writeHead(200,{'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','Content-Disposition':'attachment; filename="member-work-breakdown.xlsx"','Cache-Control':'no-store'});
   return res.end(file);
  }
  if(req.method==='GET'&&path==='/api/salary-qr'){
   if(!admin)fail('Admin access required.',403);
   const row=await get("SELECT p.qr FROM salary_preferences p JOIN salary_claims c ON c.claim_id=p.claim_id WHERE p.claim_id=? AND c.status='In progress' AND p.preference='UPI'",routeURL.searchParams.get('id'));
   if(!row?.qr)fail('This payment QR is no longer available.',404);
   res.setHeader('Cache-Control','private, no-store');
   return json(res,200,{qr:row.qr});
  }
  if(req.method==='GET'&&path==='/api/salary-sheet'){
   if(!admin)fail('Admin access required.',403);
   const records=await db.transaction(async()=>{
    const period=routeURL.searchParams.get('month');
    const pending=routeURL.searchParams.get('pending')==='1';
    const claims=(await listClaims(null)).filter(c=>(!period||c.months.includes(period))&&(!pending||c.status==='In progress'));
    const accounts=new Map((await all('SELECT claim_id,bank,holder,account_number,ifsc,branch FROM salary_claims'+(pending?" WHERE status='In progress'":''))).map(row=>[row.claim_id,row]));
    return claims.map(c=>({...c,...accounts.get(c.id)}));
   });
   const {default:ExcelJS}=await import('exceljs');
   const book=new ExcelJS.Workbook(),ws=book.addWorksheet('Salary claims',{views:[{state:'frozen',ySplit:1}]});
   ws.columns=['Claim ID','Member','Claim date (IST)','Months','Approved submissions','Amount (INR)','Status','Bank','Account holder','Account number','IFSC','Branch','Paid on','Method','UTR / reference','Preference'].map(header=>({header,width:25}));
   const {formatReportDate,reportMonth}=await import('./report-dates.mjs');
   for(const c of records){
    const row=ws.addRow([c.id,c.name,c.date,c.months.map(reportMonth).join(', '),c.approved,c.amount,c.status,c.bank,c.holder,c.account_number,c.ifsc,c.branch,c.paidOn,c.method,c.reference,c.preference||'Bank transfer']);
    formatReportDate(row.getCell(3));
   }
   ws.getColumn(6).numFmt='#,##0.00';ws.getColumn(10).numFmt='@';ws.getRow(1).font={bold:true};
   const file=await book.xlsx.writeBuffer();
   res.writeHead(200,{'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','Content-Disposition':'attachment; filename="salary-claims.xlsx"','Cache-Control':'no-store'});
   return res.end(file);
  }
  if(req.method==='GET' && path==='/api/project-report'){
   if(!admin)fail('Admin access required.',403);
   const id=Number(new URL(req.url,origin).searchParams.get('project'));
   const today=indiaDay();
   const report=await db.transaction(async()=>{
    const project=await get('SELECT title FROM campaigns WHERE id=?',id);
    if(!project)fail('Project unavailable.',404);
    const submissions=await all(`SELECT s.id,s.link,s.status,s.created,t.portal,t.due,t.urgent_deadline,u.name
     FROM submissions s JOIN tasks t ON t.id=s.task JOIN users u ON u.id=t.member
     WHERE t.campaign=? AND s.status='Approved'`,id);
    const posts=await all(`SELECT t.title,t.target_url,t.portal,t.due,t.urgent_deadline,u.name,s.id AS proof_id,s.status,s.created,s.username,s.comment_text,s.link,s.format,s.evidence,s.cloud_id
     FROM engagement_tasks t JOIN users u ON u.id=t.member JOIN engagement_submissions s ON s.task=t.id
     WHERE t.campaign=? AND s.status='Approved'`,id);
    return {project,submissions,posts,today};
   });
   const {projectWorkbook}=await import('./project-report.mjs');
   const file=await projectWorkbook(report);
   res.writeHead(200,{'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','Content-Disposition':'attachment; filename="project-progress.xlsx"','Cache-Control':'no-store'});
   return res.end(file);
  }
  if (req.method === 'GET' && path === '/api/state') {
   const today=indiaDay();
   const month=today.slice(0,7);
   const scope = admin ? [] : [user.id];
   const teamSummaries=admin?null:await teamTaskSummaries(db,user.id);
   const usage=new Map();
   if(!admin){
    const start=sqlTime(Date.parse(today+'T00:00:00Z')-indiaOffset);
    const end=sqlTime(Date.parse(today+'T00:00:00Z')-indiaOffset+dayMs);
    const rows=await all(`SELECT campaign,portal,member,SUM(used) AS used FROM (
     SELECT t.campaign,t.portal,t.member,COUNT(*) AS used FROM submissions s JOIN tasks t ON t.id=s.task WHERE s.created>=? AND s.created<? GROUP BY t.campaign,t.portal,t.member
     UNION ALL
     SELECT t.campaign,t.portal,t.member,COUNT(*) AS used FROM engagement_submissions s JOIN engagement_tasks t ON t.id=s.task WHERE s.status<>'Rejected' AND s.created>=? AND s.created<? GROUP BY t.campaign,t.portal,t.member
    ) daily GROUP BY campaign,portal,member`,start,end,start,end);
    for(const row of rows){
     const key=row.campaign+'/'+row.portal;
     usage.set(key,(usage.get(key)||0)+Number(row.used));
     if(row.member===user.id)usage.set(key+'/mine',Number(row.used));
    }
   }
   return json(res,200,restrictState({
    version:(await get('SELECT version FROM workspace_revision WHERE slot=1')).version,user, salaryReports:true, salaryExcel:true, portals:selectablePortals,
    notificationUnread:admin?undefined:await notices.unread(user.id),
    claims:grant&&!grant.includes('Salary')?[]:await listClaims(admin?null:user.id),closedThrough:lastClosed(today),claimsPaused:await claimsPaused(db),
    payroll:admin&&(!grant||grant.includes('Salary'))?await payrollRows(db):undefined,
    salaryProjects:admin?undefined:await projectEarnings(db,user.id),

    salary:admin?undefined:(await all('SELECT month,approved,paise FROM salary_months WHERE member=? ORDER BY month DESC',user.id)).map(row=>monthlySalary(row.month,row.approved,row.paise)),
    personalApproved:admin?undefined:Number((await get("SELECT COUNT(*) AS count FROM submissions s JOIN tasks t ON t.id=s.task WHERE t.member=? AND s.status='Approved' AND s.created>=? AND s.created<?",user.id,sqlTime(Date.parse(month+'-01T00:00:00Z')-indiaOffset),sqlTime(Date.UTC(Number(month.slice(0,4)),Number(month.slice(5)),1)-indiaOffset))).count),
    availability:admin?await memberAvailability():undefined,bookings:admin?await reservations():undefined,
    members:admin ? (await all("SELECT id,name,email,active,archived_at,monthly_capacity,social_accounts FROM users WHERE role='team' ORDER BY name,id"))
     .map(({social_accounts,...member})=>({...member,instagram:JSON.parse(social_accounts||'[]')
      .filter(account=>account.platform==='Instagram').map(account=>account.username)})) : [],
    teamGroups:admin ? await Promise.all((await all('SELECT id,name FROM team_groups ORDER BY name')).map(async group=>({...group,members:(await all('SELECT member FROM team_group_members WHERE group_id=? ORDER BY member',group.id)).map(row=>row.member)}))) : [],
    scanEnabled,
    commentAccounts:admin?undefined:await commentOptions(db,user.id),
    drafts:admin?{}:Object.fromEntries((await all('SELECT campaign,contents FROM link_drafts WHERE member=?',user.id)).map(d=>[d.campaign,JSON.parse(d.contents)])),
    today,
    campaigns:await Promise.all((admin ? await all('SELECT * FROM campaigns ORDER BY demo DESC,id DESC') :
     await all('SELECT c.* FROM campaigns c WHERE EXISTS(SELECT 1 FROM project_members t WHERE t.campaign=c.id AND t.member=?) ORDER BY c.id DESC',user.id)
    ).map(async project=>{
     const duration=project.duration_target!=null;
     const taskBased=Boolean(project.task_based)||Boolean(await get('SELECT id FROM engagement_tasks WHERE campaign=? AND deleted=0 LIMIT 1',project.id));
     const from=duration?project.start_date:month+'-01',to=duration?project.end_date:month+'-31';
     const counts=await get("SELECT COUNT(*) AS total,COUNT(CASE WHEN status='Approved' THEN 1 END) AS approved FROM tasks WHERE campaign=? AND urgent_deadline IS NULL AND due>=? AND due<=?",project.id,from,to);
     const goal=duration?{target:project.duration_target}:await get('SELECT target FROM monthly_targets WHERE campaign=? AND month=?',project.id,month);
     const limits=await all('SELECT portal,daily_limit FROM portal_limits WHERE campaign=?',project.id);
     const portalLimits=Object.fromEntries(limits.map(item=>[item.portal,item.daily_limit]));
     const rows=await all('SELECT p.member,p.allocation,p.platforms,p.joined_on,u.archived_at FROM project_members p JOIN users u ON u.id=p.member WHERE p.campaign=? ORDER BY p.member',project.id);
     const roster=rows.map(r=>r.member);
     const mine=rows.find(r=>r.member===user.id);
     if(!admin&&mine?.platforms)for(const portal of Object.keys(portalLimits))if(!JSON.parse(mine.platforms).includes(portal))delete portalLimits[portal];
     const remaining={},usedToday={};
     if(!admin)for(const [portal,limit] of Object.entries(portalLimits)){
      usedToday[portal]=usage.get(project.id+'/'+portal+((project.platform_plan||taskBased)?'/mine':''))||0;
      remaining[portal]=Math.max(0,limit-usedToday[portal]);
     }
     let personal;
     if(!admin){
      const mine=await get("SELECT COUNT(*) AS assigned,COUNT(CASE WHEN status='Approved' THEN 1 END) AS approved FROM tasks WHERE campaign=? AND member=? AND urgent_deadline IS NULL AND due>=? AND due<=?",project.id,user.id,from,to);
      const currentRoster=rows.filter(r=>!r.archived_at).map(r=>r.member);
      const target=goal?Math.floor(goal.target/currentRoster.length)+Number(currentRoster.indexOf(user.id)<goal.target%currentRoster.length):Number(mine.assigned);
      personal={target:rows.find(r=>r.member===user.id)?.allocation??target,approved:Number(mine.approved)};
      if(duration)personal.availableToday=await scheduledRemaining(project.id,user.id,await durationAllocation(project.id,user.id));
     }
     return {...project,taskBased,personal,teamMetrics:admin?undefined:(teamSummaries.get(project.id)||{assigned:0,completed:0,approved:0,changes:0,rejected:0}),memberPlans:admin?Object.fromEntries(rows.map(r=>[r.member,{target:r.allocation,joined:r.joined_on,platforms:r.platforms?JSON.parse(r.platforms):null}])):undefined,roster:admin?roster:undefined,portalLimits,remaining,usedToday,monthlyTarget:goal?.target??null,monthlyRequired:Number(goal?.target??counts.total),monthlyApproved:Number(counts.approved)};
    })),
    tasks:visibleTasks(await all("SELECT t.*,c.client,c.title AS \"campaignTitle\",c.brief,u.name,u.archived_at AS member_archived_at,(SELECT MAX(s.correction_until) FROM submissions s WHERE s.task=t.id AND s.status='Changes requested') AS correction_until FROM tasks t JOIN campaigns c ON t.campaign=c.id JOIN users u ON t.member=u.id "+(admin?'':'WHERE t.member=? ')+'ORDER BY t.id DESC',...scope),admin),
    submissions:await all('SELECT s.*,t.campaign,t.title,t.portal,t.member,c.title AS "campaignTitle", '+(admin?'EXISTS(SELECT 1 FROM submissions d WHERE d.canonical=s.canonical AND d.task<>s.task)':'FALSE')+' AS duplicate FROM submissions s JOIN tasks t ON t.id=s.task JOIN campaigns c ON c.id=t.campaign '+(admin?'':'WHERE t.member=? ')+'ORDER BY s.id DESC',...scope),
    engagementTasks:visibleTasks(await all("SELECT t.*,COALESCE(t.pay_paise,c.pay_paise,250) AS effective_pay_paise,c.title AS \"campaignTitle\",u.name,u.archived_at AS member_archived_at,(SELECT MAX(s.correction_until) FROM engagement_submissions s WHERE s.task=t.id AND s.status='Changes requested') AS correction_until FROM engagement_tasks t JOIN campaigns c ON t.campaign=c.id JOIN users u ON t.member=u.id WHERE t.deleted=0 "+(admin?'':'AND t.member=? ')+'ORDER BY t.id DESC',...scope),admin),
    engagementSubmissions:await all(proofQuery+(admin?'':'WHERE t.member=? ')+'ORDER BY s.id DESC',...scope),
    serverTime:Date.now()
   },grant));
  }
  if (req.method === 'POST' && path === '/api/logout') {
   const data=await body(req);
   await db.transaction(async()=>{
    if(!admin)await notices.logout(user,data.device);
    await run('DELETE FROM oauth_sessions WHERE token=?',sessionHash(token));
   });
   res.setHeader('Set-Cookie',cookieName+'='+cookieFlags+'; Max-Age=0');
   return json(res,200,{ok:true});
  }
  const action = path.slice(5);
  if (req.method !== 'POST' || !path.startsWith('/api/') || !Object.hasOwn(mutations,action)) fail('Page not found.',404);
  if (['saveProfile','claimSalary','saveDraft','submit','submitBatch','submitProject','editLink','submitEngagement','editEngagement','deleteEngagement'].includes(action) === admin) fail('This action is unavailable for your role.',403);
  const isProof=action==='submitEngagement'||action==='editEngagement';
  const data = await body(req,isProof);
  if(action==='claimSalary'||action==='archivedClaim')await preparePreference(data);
  data.createdAssets=[];
  delete data.preparedProof;
  let result;
  try {
   if(isProof){
    const current=await findSessionUser();
    if(!current)fail('Your session ended. Sign in again.',401);
    const {task,prior,identity}=await checkComment(data,current,action==='editEngagement');
    const proof=await engagementProof(task,data,identity,prior);
    data.preparedProof={...proof,task,accountKey:identity.key,previousStatus:prior?.status,previousHash:prior?.evidence_hash};
   }
   result = await db.transaction(async ()=>{
   const current=await findSessionUser();
   if(!current)fail('Your session ended. Sign in again.',401);
   const live=await acl.access(current);
   permitted(live,action);
   if(live&&!live.includes('Finance')){
    if(data.taskPay||data.projectPay)fail('Finance access required to set pay.',403);
    data.keepPay=true;
   }else data.keepPay=false;
   const value=await mutations[action](data,current);
   await acl.audit(current,action,data);
   if(action!=='saveDraft')await run('UPDATE workspace_revision SET version=version+1 WHERE slot=1');
   return value;
  });
  }catch(error){
   for(const id of data.createdAssets)await db.transaction(()=>enqueueCleanup(id));
   throw error;
  }finally{void cleanProofs();void notices.drain();}
  return json(res,200,result ?? {ok:true});
 } catch (error) {
  if (!error.status) console.error(error);
  json(res,error.status ?? 500,{pngRetry:error.pngRetry,error:error.status ? error.message : 'Something went wrong. Try again.'});
 }
});

async function enqueueCleanup(id){
 await run('INSERT INTO proof_cleanup(public_id) VALUES(?) ON CONFLICT DO NOTHING',id);
}
let cleaning=false;
async function cleanProofs(){
 if(cleaning)return;
 cleaning=true;
 try{
  for(const row of await db.transaction(()=>all('SELECT public_id FROM proof_cleanup LIMIT 100'))){
   await destroyProof(row.public_id);
   await db.transaction(()=>run('DELETE FROM proof_cleanup WHERE public_id=?',row.public_id));
  }
 }catch{console.warn('Screenshot cleanup pending; retry scheduled.');}
 finally{cleaning=false;}
}
if(!readOnly && process.env.RUN_PROOF_JOBS==='true'){
 void cleanProofs();
 setInterval(cleanProofs,60000).unref();
}
// Move existing screenshot proofs gradually, retaining the original until the upload commits.
let migrating=false;
async function migrateProof(){
 if(migrating||!process.env.CLOUDINARY_CLOUD_NAME||!process.env.CLOUDINARY_API_KEY||!process.env.CLOUDINARY_API_SECRET)return;
 migrating=true;
 let uploaded;
 try{
  await db.transaction(async()=>{
   const row=await get("SELECT s.id,s.evidence,t.campaign FROM engagement_submissions s JOIN engagement_tasks t ON s.task=t.id WHERE s.cloud_id IS NULL AND s.format IN ('screenshot','both') AND s.evidence LIKE 'data:image/%' ORDER BY s.id LIMIT 1");
   if(!row)return;
   uploaded=await uploadProof(row.campaign,row.evidence);
   const hash=createHash('sha256').update(Buffer.from(row.evidence.slice(row.evidence.indexOf(',')+1),'base64')).digest('hex');
   await run('UPDATE engagement_submissions SET cloud_id=?,evidence=?,image_hash=?,evidence_hash=? WHERE id=?',uploaded.id,uploaded.url,hash,hash,row.id);
  });
 }catch{
  if(uploaded)await db.transaction(()=>enqueueCleanup(uploaded.id));
  console.warn('Screenshot migration pending; retry scheduled.');
 }finally{migrating=false;}
}
if(!readOnly && process.env.RUN_PROOF_JOBS==='true')setInterval(migrateProof,60000).unref();

// Upgrade an existing Socials database without running unrelated historical backfills.
if(!readOnly && process.env.RUN_MIGRATIONS==='payroll'){
 await db.transaction(async()=>{
  const check=()=>get(`SELECT
   (SELECT COUNT(*) FROM salary_months) AS months,
   (SELECT SUM(paise) FROM salary_months) AS earned,
   (SELECT COUNT(*) FROM salary_claims) AS claims,
   (SELECT COUNT(*) FROM salary_claim_months) AS periods,
   (SELECT SUM(paise) FROM salary_claim_months) AS claimed,
   (SELECT SUM(m.paise) FROM salary_claim_months m JOIN salary_claims c ON c.claim_id=m.claim_id WHERE c.status='Paid') AS paid`);
  const before=await check();
  await db.exec(paymentSchema);
  await db.exec(preferenceSchema);
  if(JSON.stringify(before)!==JSON.stringify(await check()))throw Error('Payroll reconciliation failed');
 });
 startup('Payroll table ready, existing counts and balances unchanged');
}
// Rolling release on existing hosted databases. Avoid historical backfills and
// skip DDL locks entirely after the first successful upgrade.
if(hosted && db.postgres && !readOnly && !migrate){
 if(!await get("SELECT 1 AS present FROM information_schema.tables WHERE table_schema=current_schema() AND table_name='salary_preferences'"))await db.exec(preferenceSchema);
 const columns=await all(`SELECT column_name FROM information_schema.columns
  WHERE table_schema=current_schema() AND ((table_name='engagement_tasks' AND column_name='assigned_comments')
  OR (table_name='engagement_submissions' AND column_name='assigned_comment'))`);
 if(columns.length!==2)await db.transaction(async()=>{
  await db.exec("SET LOCAL lock_timeout = '3s'");
  await db.exec('ALTER TABLE engagement_tasks ADD COLUMN IF NOT EXISTS assigned_comments TEXT');
  await db.exec('ALTER TABLE engagement_submissions ADD COLUMN IF NOT EXISTS assigned_comment TEXT');
 });
}
if(!readOnly)await get('SELECT t.assigned_comments,s.assigned_comment FROM engagement_tasks t,engagement_submissions s LIMIT 0');
await get('SELECT claim_id,paid_on,method,reference FROM salary_payments LIMIT 0');
await get('SELECT users.firebase_uid,users.archived_at,oauth_sessions.absolute_expiry,campaigns.title,submissions.correction_until,engagement_submissions.correction_until FROM users,oauth_sessions,campaigns,submissions,engagement_submissions LIMIT 0');
ready=true;
startup('Database ready');
console.log('PR API listening on '+port);
if(notices){
 const sendPending=()=>notices.drain();
 let salaryChecked='';
 const checkDeadlines=()=>db.transaction(async()=>{
  await expireCorrections(db,notices);
  await notices.reminders();
  const today=indiaDay();
  if(today!==salaryChecked){
   await remind(db,notices,today);
   salaryChecked=today;
  }
 }).then(sendPending).catch(()=>console.warn('Task deadlines or notification reminders pending.'));
 void checkDeadlines();
 setInterval(sendPending,10000).unref();
 setInterval(checkDeadlines,60000).unref();
}
