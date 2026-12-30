import { createHash } from 'node:crypto';

export const mailSchema = `
 CREATE TABLE IF NOT EXISTS team_mail (
  request_id TEXT PRIMARY KEY, author INTEGER NOT NULL REFERENCES users(id),
  fingerprint TEXT NOT NULL, created TEXT NOT NULL, sender TEXT NOT NULL, reply_to TEXT NOT NULL,
  audience TEXT NOT NULL, recipients TEXT NOT NULL, subject TEXT NOT NULL, message TEXT NOT NULL,
  status TEXT NOT NULL, accepted INTEGER NOT NULL DEFAULT 0, problem TEXT NOT NULL DEFAULT ''
 );
 CREATE INDEX IF NOT EXISTS team_mail_created ON team_mail(created);
`;

const address = /^[^\s@,;<>:"\\\[\]]+@[^\s@,;<>:"\\\[\]]+\.[^\s@,;<>:"\\\[\]]+$/;
const batchSize = 100;
function reject(message, status = 400) {
 throw Object.assign(new Error(message), { status });
}

export function configuration() {
 const name = process.env.RESEND_FROM_NAME?.trim() || 'Madds Socials';
 const email = process.env.RESEND_FROM_EMAIL?.trim() || 'team@maddsofficial.com';
 const ready = Boolean(process.env.RESEND_API_KEY?.trim()) && address.test(email) && !/[\r\n<>]/.test(name);
 return {name, email, ready, defaultReplyTo:'madds.support@gmail.com'};
}

export async function mailHistory(db, page) {
 if (!Number.isSafeInteger(page) || page < 0 || page > 1000000) reject('Invalid email history page.');
 const rows = await db.all(`SELECT m.created, u.name AS author, m.sender, m.reply_to, m.audience,
  m.recipients, m.subject, m.message, m.status, m.accepted, m.problem FROM team_mail m
  JOIN users u ON u.id=m.author ORDER BY m.created DESC, m.request_id DESC LIMIT 11 OFFSET ?`, page * 10);
 const items = rows.slice(0,10).map(row=>{
  const status = row.status==='sending' && Date.now()-Date.parse(row.created)>300000 ? 'unconfirmed' : row.status;
  // Batches run in roster order and stop at the first error.
  const recipients = JSON.parse(row.recipients).map((person,index)=>({
   ...person, status:index<row.accepted ? 'accepted' : index<row.accepted+batchSize ? status : 'waiting'
  }));
  return {...row, recipients, status};
 });
 return {sender:configuration(), more:rows.length>10, items};
}

// Resolve addresses from the current roster and require an exact match with the preview.
async function audienceFor(db, scope, target, selected) {
 let audience, join = '', args = [];
 if (scope === 'project') {
  const project = await db.get('SELECT title FROM campaigns WHERE id=?', target);
  if (!project) reject('Project unavailable. Refresh the page and review the recipients again.', 409);
  audience = project.title;
  join = 'JOIN project_members p ON p.member=u.id AND p.campaign=?';
  args = [target];
 } else if (scope === 'group') {
  const group = await db.get('SELECT name FROM team_groups WHERE id=?', target);
  if (!group) reject('Group unavailable. Refresh the page and review the recipients again.', 409);
  audience = group.name;
  join = 'JOIN team_group_members g ON g.member=u.id AND g.group_id=?';
  args = [target];
 } else if (scope === 'all') audience = 'All active members';
 else if (scope === 'selected') audience = 'Selected members';
 else reject('Choose an audience.');

 const wanted = new Map(selected.map(person=>[person.id, person.email]));
 const rows = await db.all(`SELECT u.id,u.name,u.email FROM users u ${join}
  WHERE u.role='team' AND u.active=1 AND u.email IS NOT NULL AND u.email<>'' ORDER BY u.id`, ...args);
 const recipients = scope==='selected' ? rows.filter(row=>wanted.has(row.id)) : rows;
 if (recipients.length!==selected.length || recipients.some(row=>wanted.get(row.id)!==row.email)) {
  reject('The recipient list has changed. Refresh the page and review it again.', 409);
 }
 if (recipients.some(row=>!address.test(row.email))) reject('Check member email addresses in Team before sending.');
 return {audience, recipients};
}

function providerError(status) {
 if (status===401 || status===403) return 'Check the Resend key, sending permissions and verified domain in Render.';
 if (status===429) return 'Resend reached a sending limit. Check your quota before sending again.';
 return 'Resend rejected the request. Check the sender and recipients in Resend.';
}

export async function sendTeamMail(db, admin, data) {
 const sender = configuration();
 if (!sender.ready) reject('Email is unavailable. Check the Resend settings on the server.', 503);
 const {requestId, scope, target, recipients, replyTo=sender.defaultReplyTo} = data;
 const subject = typeof data.subject==='string' ? data.subject.trim() : '';
 const message = typeof data.message==='string' ? data.message.trim() : '';
 if (typeof requestId!=='string' || !/^[a-f0-9-]{36}$/i.test(requestId)) reject('Invalid email request ID.');
 if (!subject || subject.length>180 || /[\r\n\0]/.test(subject)) reject('Enter a single-line subject up to 180 characters.');
 if (!message || message.length>10000) reject('Enter a message up to 10,000 characters.');
 if (![sender.defaultReplyTo, sender.email, admin.email].includes(replyTo) || !address.test(replyTo)) reject('Choose a valid reply address.');
 if (!Array.isArray(recipients) || !recipients.length || recipients.some(p=>!Number.isSafeInteger(p?.id) || typeof p.email!=='string')) reject('Choose active team members.');
 if (['project','group'].includes(scope) && !Number.isSafeInteger(target)) reject('Choose a project or group.');
 const from = `${sender.name} <${sender.email}>`;
 const fingerprint = createHash('sha256').update(JSON.stringify([admin.id,from,replyTo,scope,target,recipients,subject,message])).digest('hex');
 const reservation = await db.transaction(async ()=>{
  const existing = await db.get('SELECT fingerprint,status,accepted,problem FROM team_mail WHERE request_id=?',requestId);
  if (existing) {
   if (existing.fingerprint!==fingerprint) reject('This request was used for a different message.',409);
   return {result:{status:existing.status,accepted:existing.accepted,problem:existing.problem}};
  }
  const resolved = await audienceFor(db,scope,target,recipients);
  await db.run(`INSERT INTO team_mail(request_id,author,fingerprint,created,sender,reply_to,audience,recipients,subject,message,status)
   VALUES(?,?,?,?,?,?,?,?,?,?,'sending')`,requestId,admin.id,fingerprint,new Date().toISOString(),from,replyTo,
   resolved.audience,JSON.stringify(resolved.recipients),subject,message);
  return resolved;
 });
 if (reservation.result) return reservation.result;

 // Never hold a workspace write lock during a network request. Each person gets a private copy.
 let accepted = 0, status = 'sending', problem = '';
 while (accepted<reservation.recipients.length) {
  const batch = reservation.recipients.slice(accepted,accepted+batchSize).map(({email})=>({
   from, to:[email], reply_to:replyTo, subject, text:message
  }));
  try {
   const response = await fetch('https://api.resend.com/emails/batch',{
    method:'POST', signal:AbortSignal.timeout(15000),
    headers:{Authorization:'Bearer '+process.env.RESEND_API_KEY.trim(),'Content-Type':'application/json',
     'Idempotency-Key':`team-mail/${requestId}/${accepted}`},
    body:JSON.stringify(batch)
   });
   if (!response.ok && response.status<500 && response.status!==408) {
    status = 'failed';
    problem = providerError(response.status);
   } else {
    const payload = await response.json();
    if (!response.ok || !Array.isArray(payload.data) || payload.data.length!==batch.length || payload.data.some(item=>!item?.id)) {
     throw new Error('Unconfirmed batch');
    }
    accepted += batch.length;
    if (accepted===reservation.recipients.length) status='accepted';
   }
  } catch {
   status = 'unconfirmed';
   problem = 'Resend did not confirm the request. Check the Resend logs before sending again.';
  }
  await db.transaction(()=>db.run('UPDATE team_mail SET status=?,accepted=?,problem=? WHERE request_id=?',status,accepted,problem,requestId));
  if (status!=='sending') break;
 }
 return {status, accepted, problem};
}
