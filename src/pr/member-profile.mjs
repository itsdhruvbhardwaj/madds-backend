import { accountKey } from './comment-accounts.mjs';

const platforms = [
 'Instagram','Facebook','YouTube','LinkedIn','X / Twitter','Threads','Snapchat','TikTok',
 'Reddit','Pinterest','Quora','Telegram','WhatsApp','Discord','Bluesky','Medium',
 'Substack','WordPress','Blogger','Shiksha'
];

function fail(message, status=400) {
 throw Object.assign(new Error(message), {status});
}

export async function readProfile(db, viewer, member) {
 if (viewer.role!=='admin' && (viewer.role!=='team' || member!=null)) fail('You can only view your own profile.',403);
 const id = viewer.role==='admin' ? Number(member) : viewer.id;
 if (!Number.isSafeInteger(id) || id<1) fail('Choose a team member.');
 const row = await db.get("SELECT id,name,email,active,archived_at,mobile,social_accounts FROM users WHERE id=? AND role='team'",id);
 if (!row) fail('Team member unavailable.',404);
 const {social_accounts, ...identity} = row;
 return {...identity, mobile:row.mobile||'', accounts:JSON.parse(social_accounts||'[]'),
  platforms:viewer.role==='team'?['Instagram','X / Twitter','YouTube']:undefined};
}

export async function memberTaskStats(db, member, today) {
 // Post timestamps are UTC. Link assignment dates are stored as India calendar days.
 const midnight=Date.parse(today);
 const start=new Date(midnight-29*86400000).toISOString().slice(0,10);
 const utcBoundary=offset=>new Date(midnight+offset*86400000-19800000).toISOString().slice(0,19).replace('T',' ');
 const totals=await db.get(`WITH assignments AS (
  SELECT t.submission_limit AS required_count,COUNT(s.id) AS done
  FROM engagement_tasks t LEFT JOIN engagement_submissions s
   ON s.task=t.id AND s.status IN ('Submitted','Approved')
  WHERE t.member=? AND t.deleted=0 AND t.created>=? AND t.created<?
  GROUP BY t.id,t.submission_limit
  UNION ALL
  SELECT 1,CASE WHEN status IN ('Submitted','Approved') THEN 1 ELSE 0 END
  FROM tasks WHERE member=? AND assigned_on BETWEEN ? AND ?
 )
 SELECT COALESCE(SUM(required_count),0) AS assigned,COALESCE(SUM(done),0) AS completed FROM assignments`,
 member,utcBoundary(-29),utcBoundary(1),member,start,today);
 return {assigned:Number(totals.assigned),completed:Number(totals.completed)};
}

function profileUrl(value, label) {
 if (value===undefined || value==='') return '';
 if (typeof value!=='string') fail(label+'Enter a valid profile URL.');
 const url = value.trim();
 if (!url) return '';
 if (url.length>2048 || !/^https?:\/\/[^\s/\\]/i.test(url) || /[\s\\]/.test(url) || !URL.canParse(url)) {
  fail(label+'Enter a full profile URL starting with https:// or http://.');
 }
 const parsed = new URL(url);
 if (parsed.username || parsed.password) fail(label+'Remove login details from the profile URL.');
 return parsed.href;
}

export async function saveProfile(db, viewer, data) {
 if (viewer.role!=='team' || data.member!=null) fail('You can only edit your own profile.',403);
 if (typeof data.mobile!=='string' || !Array.isArray(data.accounts)) fail('Provide a mobile field and social accounts.');
 const mobile = data.mobile.trim();
 if (mobile && (mobile.length>32 || !/^\+?[\d ()-]+$/.test(mobile) || !/^\d{7,15}$/.test(mobile.replace(/\D/g,'')))) {
  fail('Enter a mobile number with 7 to 15 digits, or leave it blank.');
 }
 const seen = new Set();
 const accounts = data.accounts.map((entry,index)=>{
  const label = 'Account '+(index+1)+'. ';
  if (!platforms.includes(entry?.platform)) fail(label+'Choose a platform.');
  const username = typeof entry.username==='string' ? entry.username.trim() : '';
  if (!accountKey(username) || username.length>100 || /[\u0000-\u001f]/.test(username)) {
   fail(label+'Enter a username up to 100 characters.');
  }
  const key = entry.platform+'/'+accountKey(username);
  if (seen.has(key)) fail(label+'This username is already listed for '+entry.platform+'.');
  seen.add(key);
  return {platform:entry.platform, username, url:profileUrl(entry.url,label)};
 });
 // The session determines ownership. All fields are validated before replacing the saved list.
 const result = await db.run("UPDATE users SET mobile=?,social_accounts=? WHERE id=? AND role='team' AND active=1",
  mobile||null, JSON.stringify(accounts), viewer.id);
 if (!result.changes) fail('Sign in to continue.',401);
 return {mobile, accounts};
}
