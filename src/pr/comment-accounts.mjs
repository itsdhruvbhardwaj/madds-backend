function fail(message,status=400){
 throw Object.assign(new Error(message),{status});
}

export function accountKey(username){
 return typeof username==='string'
  ? username.normalize('NFKC').replace(/[\u200B-\u200F\uFEFF]/g,'').trim().replace(/^@+/,'').trim().toLowerCase()
  : '';
}

export function commentLimit(value){
 const limit=Number(value);
 if(!Number.isSafeInteger(limit)||limit<1||limit>1000000)fail('Enter 1 to 1,000,000 comments per username.');
 return limit;
}

async function profileAccounts(db,member){
 const row=await db.get('SELECT social_accounts FROM users WHERE id=?',member);
 return JSON.parse(row?.social_accounts||'[]');
}

// One assignment per member shares a task key. Only send counts for the viewer's own handles.
export async function commentOptions(db,member){
 const accounts=await profileAccounts(db,member);
 if(!accounts.length)return [];
 const usage=new Map();
 const rows=await db.all(`SELECT mine.task_key,mine.portal,s.account_key,COUNT(*) AS used
  FROM engagement_tasks mine
  JOIN engagement_tasks t ON t.task_key=mine.task_key AND t.campaign=mine.campaign AND t.portal=mine.portal
  JOIN engagement_submissions s ON s.task=t.id
  WHERE mine.member=? AND mine.deleted=0 AND (s.status<>'Rejected' OR mine.task_key LIKE 'vote-%') AND s.account_key IS NOT NULL
  GROUP BY mine.task_key,mine.portal,s.account_key`,member);
 for(const row of rows){
  const key=row.portal+'/'+row.account_key;
  if(!usage.has(key))usage.set(key,{});
  usage.get(key)[row.task_key]=Number(row.used);
 }
 return accounts.map(({platform,username})=>({platform,username,usage:usage.get(platform+'/'+accountKey(username))||{}}));
}

export function commentIdentity(task,username,prior=null){
 if(task.submission_mode==='link_only'&&task.portal!=='Instagram'){
  return {username:prior?.username??null,key:prior?.account_key??null};
 }
 const canSwitch=task.portal==='Instagram'&&['Submitted','Changes requested'].includes(prior?.status);
 if(prior?.account_key&&(!canSwitch||username===undefined||accountKey(username)===prior.account_key)){
  if(!canSwitch&&username!==undefined&&username!==prior.username)fail('The username on an existing comment cannot be changed.',409);
  return {username:prior.username,key:prior.account_key};
 }
 const key=accountKey(username);
 if(!key)fail('Choose the username you used to comment.');
 const account=JSON.parse(task.social_accounts||'[]').find(a=>a.platform===task.portal&&a.username===username);
 if(!account)fail('Choose a saved '+task.portal+' username from your profile.',403);
 const used=Number(task.comments_used);
 if(task.portal==='Instagram'&&used>=task.comments_per_id)fail(account.username+' has already made '+used+' comment'+(used===1?'':'s')+' on this task. Choose another username.',409);
 return {username:account.username,key};
}

export async function checkLimitChange(db,project,taskKey,limit){
 const row=await db.get(`SELECT COUNT(*) AS used FROM engagement_submissions s
  JOIN engagement_tasks t ON t.id=s.task WHERE t.campaign=? AND t.task_key=? AND s.status<>'Rejected' AND s.account_key IS NOT NULL
  GROUP BY s.account_key ORDER BY COUNT(*) DESC LIMIT 1`,project,taskKey);
 if(Number(row?.used)>limit)fail('One username already has '+row.used+' comments. Set the limit to at least '+row.used+'.',409);
}
