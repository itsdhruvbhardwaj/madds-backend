import * as webpush from 'web-push';
import {randomUUID} from 'node:crypto';
import {fail,field} from '../shared/http.mjs';

const schema=`
 CREATE TABLE IF NOT EXISTS pr_push_keys(slot INTEGER PRIMARY KEY, public_key TEXT NOT NULL, private_key TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS pr_push_devices(device TEXT PRIMARY KEY, member INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, endpoint TEXT UNIQUE, p256dh TEXT, auth TEXT, permission TEXT NOT NULL, checked BIGINT NOT NULL);
 CREATE TABLE IF NOT EXISTS pr_notifications(id TEXT PRIMARY KEY, member INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, kind TEXT NOT NULL, title TEXT NOT NULL, message TEXT NOT NULL, post_task INTEGER REFERENCES engagement_tasks(id) ON DELETE SET NULL, link_task INTEGER REFERENCES tasks(id) ON DELETE SET NULL, created BIGINT NOT NULL, read_at BIGINT, batch TEXT, reminder_key TEXT);
 CREATE INDEX IF NOT EXISTS pr_notifications_inbox ON pr_notifications(member,created);
 CREATE UNIQUE INDEX IF NOT EXISTS pr_notifications_batch ON pr_notifications(batch,member) WHERE batch IS NOT NULL;
 CREATE TABLE IF NOT EXISTS pr_notification_targets(notification TEXT PRIMARY KEY REFERENCES pr_notifications(id) ON DELETE CASCADE, destination TEXT NOT NULL, project INTEGER REFERENCES campaigns(id) ON DELETE SET NULL);
 CREATE TABLE IF NOT EXISTS pr_push_delivery(notification TEXT NOT NULL REFERENCES pr_notifications(id) ON DELETE CASCADE, device TEXT NOT NULL REFERENCES pr_push_devices(device) ON DELETE CASCADE, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at BIGINT NOT NULL, PRIMARY KEY(notification,device));
 CREATE INDEX IF NOT EXISTS pr_push_pending ON pr_push_delivery(status,next_at);
 CREATE TABLE IF NOT EXISTS pr_post_opens(task INTEGER PRIMARY KEY REFERENCES engagement_tasks(id) ON DELETE CASCADE, opened BIGINT NOT NULL);
 CREATE TABLE IF NOT EXISTS pr_link_opens(task INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE, opened BIGINT NOT NULL);
`;
const validDevice=value=>typeof value==='string'&&/^[a-f0-9-]{36}$/i.test(value);
const stores={post:{tasks:'engagement_tasks',opens:'pr_post_opens',column:'post_task'},link:{tasks:'tasks',opens:'pr_link_opens',column:'link_task'}};
const taskStore=type=>Object.hasOwn(stores,type)?stores[type]:null;
const deadlineOf=task=>task.expires_at?Date.parse(task.expires_at):task.urgent_deadline?Date.parse(task.urgent_deadline+':00+05:30'):Date.parse(task.due+'T23:59:59+05:30');
const provider=host=>host==='fcm.googleapis.com'||host==='web.push.apple.com'||host.endsWith('.push.apple.com')||host.endsWith('.push.services.mozilla.com')||host.endsWith('.notify.windows.com')||host.endsWith('.wns.windows.com');
function subscription(value){
 if(!value||typeof value.endpoint!=='string'||value.endpoint.length>2048)fail('Invalid notification subscription.');
 let url;try{url=new URL(value.endpoint)}catch{fail('Invalid notification endpoint.');}
 if(url.protocol!=='https:'||url.port||url.username||url.password||!provider(url.hostname))fail('Unsupported notification provider.');
 const valid=(key,length)=>typeof key==='string'&&/^[A-Za-z0-9_-]+$/.test(key)&&Buffer.from(key,'base64url').length===length;
 if(!valid(value.keys?.p256dh,65)||!valid(value.keys?.auth,16))fail('Invalid notification keys.');
 return {endpoint:url.href,p256dh:value.keys.p256dh,auth:value.keys.auth};
}

export async function notifications(db,subject,{send=(...args)=>webpush.sendNotification(...args)}={}){
 const {all,get,run}=db;
 await db.exec(schema);
 let keys=await get('SELECT public_key,private_key FROM pr_push_keys WHERE slot=1');
 if(!keys){
  const pair=webpush.generateVAPIDKeys();
  await run('INSERT INTO pr_push_keys VALUES(1,?,?) ON CONFLICT DO NOTHING',pair.publicKey,pair.privateKey);
  keys=await get('SELECT public_key,private_key FROM pr_push_keys WHERE slot=1');
 }
 async function enqueue(member,kind,title,message,{type,task,batch=null,reminderKey=null,destination=null,project=null}={}){
  if(!await get("SELECT id FROM users WHERE id=? AND role='team' AND active=1",member))return;
  const id=randomUUID(),created=Date.now();
  const result=await run('INSERT INTO pr_notifications(id,member,kind,title,message,post_task,link_task,created,batch,reminder_key) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING',id,member,kind,title.slice(0,120),message.slice(0,500),type==='post'?task:null,type==='link'?task:null,created,batch,reminderKey);
  if(result.changes){
   if(destination)await run('INSERT INTO pr_notification_targets(notification,destination,project) VALUES(?,?,?)',id,destination,project);
   await run("INSERT INTO pr_push_delivery(notification,device,status,next_at) SELECT ?,device,'queued',? FROM pr_push_devices WHERE member=? AND endpoint IS NOT NULL AND permission='granted' ON CONFLICT DO NOTHING",id,created,member);
  }
 }
 async function taskEvent(type,taskId,kind,title,message){
  const store=taskStore(type);
  const task=await get('SELECT t.member,t.title,t.due,c.title AS project FROM '+store.tasks+' t JOIN campaigns c ON c.id=t.campaign WHERE t.id=?',taskId);
  if(kind==='cancelled')await run("UPDATE pr_push_delivery SET status='cancelled' WHERE status IN ('queued','sending') AND notification IN (SELECT id FROM pr_notifications WHERE "+store.column+"=? AND kind IN ('assigned','updated','reminder'))",taskId);
  if(task)await enqueue(task.member,kind,title, message||task.project+' · '+task.title+' · Due '+task.due,{type,task:taskId});
 }
 async function register(user,data){
  if(!validDevice(data.device)||!['granted','denied','default','unsupported'].includes(data.permission))fail('Invalid notification settings.');
  const sub=data.permission==='granted'&&data.subscription?subscription(data.subscription):null;
  // A browser may switch accounts or rotate its push endpoint. Invalidate old queued deliveries.
  const previous=await get('SELECT member,endpoint FROM pr_push_devices WHERE device=?',data.device);
  if(previous&&(previous.member!==user.id||previous.endpoint!==(sub?.endpoint??null)))await run('DELETE FROM pr_push_devices WHERE device=?',data.device);
  if(sub)await run('DELETE FROM pr_push_devices WHERE endpoint=? AND device<>?',sub.endpoint,data.device);
  await run('INSERT INTO pr_push_devices(device,member,endpoint,p256dh,auth,permission,checked) VALUES(?,?,?,?,?,?,?) ON CONFLICT(device) DO UPDATE SET member=excluded.member,endpoint=excluded.endpoint,p256dh=excluded.p256dh,auth=excluded.auth,permission=excluded.permission,checked=excluded.checked',data.device,user.id,sub?.endpoint??null,sub?.p256dh??null,sub?.auth??null,data.permission,Date.now());
 }
 // Test pushes never enter the member inbox or the normal delivery queue.
 const testing=new Map();
 async function testDevice(user,data){
  if(user.role!=='team'||!validDevice(data.device))fail('Choose your own registered device.',403);
  const row=await get("SELECT endpoint,p256dh,auth FROM pr_push_devices WHERE device=? AND member=? AND permission='granted'",data.device,user.id);
  if(!row?.endpoint||row.endpoint!==data.endpoint)fail('Device registration changed. Refresh notifications and retry.',409);
  const now=Date.now();
  for(const [id,until] of testing)if(until<=now)testing.delete(id);
  if(testing.has(user.id))fail('Wait 10 seconds before sending another test.',429);
  testing.set(user.id,now+10000);
  try{
   await send({endpoint:row.endpoint,keys:{p256dh:row.p256dh,auth:row.auth}},
    JSON.stringify({kind:'device-test',id:'device-test',title:'Madds Socials',body:'Test successful. This device can receive notifications.'}),
    {TTL:60,timeout:8000,vapidDetails:{subject,publicKey:keys.public_key,privateKey:keys.private_key}});
   return {accepted:true};
  }catch(error){
   if([404,410].includes(error.statusCode))return {expired:true};
   if([401,403].includes(error.statusCode))fail('Push service rejected the server credentials. Contact the admin.',502);
   fail('Push service could not confirm the test. Check your connection and retry.',502);
  }
 }
 async function unread(member){return Number((await get('SELECT COUNT(*) AS n FROM pr_notifications WHERE member=? AND read_at IS NULL',member)).n);}
 async function inbox(user){
  return {deviceTest:true,publicKey:keys.public_key,unread:await unread(user.id),items:await all('SELECT n.id,n.kind,n.title,n.message,n.post_task,n.link_task,n.created,n.read_at,t.destination,t.project FROM pr_notifications n LEFT JOIN pr_notification_targets t ON t.notification=n.id WHERE n.member=? ORDER BY n.created DESC,n.id LIMIT 100',user.id)};
 }
 async function markRead(user,id){
  if(!validDevice(id))fail('Invalid notification.');
  const item=await get('SELECT n.id,n.post_task,n.link_task,n.read_at,t.destination,t.project FROM pr_notifications n LEFT JOIN pr_notification_targets t ON t.notification=n.id WHERE n.id=? AND n.member=?',id,user.id);
  if(!item)fail('Notification unavailable.',404);
  const result=await run('UPDATE pr_notifications SET read_at=? WHERE id=? AND read_at IS NULL',Date.now(),id);
  if(result.changes)await run('UPDATE workspace_revision SET version=version+1 WHERE slot=1');
  return item;
 }
 async function opened(user,type,id){
  const store=taskStore(type);
  if(!store||!Number.isSafeInteger(id)||id<1)fail('Invalid task.');
  if(!await get('SELECT t.id FROM '+store.tasks+' t JOIN project_members p ON p.member=t.member AND p.campaign=t.campaign WHERE t.id=? AND t.member=?'+(type==='post'?' AND t.deleted=0':''),id,user.id))fail('Task unavailable.',404);
  const receipt=await run('INSERT INTO '+store.opens+'(task,opened) VALUES(?,?) ON CONFLICT(task) DO NOTHING',id,Date.now());
  const read=await run('UPDATE pr_notifications SET read_at=? WHERE member=? AND '+store.column+'=? AND read_at IS NULL',Date.now(),user.id,id);
  if(receipt.changes||read.changes)await run('UPDATE workspace_revision SET version=version+1 WHERE slot=1');
 }
 async function adminStatus(type,id){
  const members=await all("SELECT u.id,u.name,u.active,COUNT(CASE WHEN d.permission='granted' AND d.endpoint IS NOT NULL THEN 1 END) AS enabled,MAX(d.checked) AS checked FROM users u LEFT JOIN pr_push_devices d ON d.member=u.id WHERE u.role='team' GROUP BY u.id,u.name,u.active ORDER BY u.name,u.id");
  let receipts=[];
  if(type&&id){
   const store=taskStore(type);
   if(!store||!Number.isSafeInteger(id)||id<1)fail('Invalid task.');
   const task=await get('SELECT * FROM '+store.tasks+' WHERE id=?',id);
   if(!task)fail('Task unavailable.',404);
   const match=type==='post'?'t.campaign=? AND t.task_key=? AND t.deleted=0':'t.campaign=? AND t.title=? AND t.portal=? AND t.due=?';
   receipts=await all('SELECT t.id,t.member,u.name,u.active,o.opened,t.status FROM '+store.tasks+' t JOIN users u ON u.id=t.member LEFT JOIN '+store.opens+' o ON o.task=t.id WHERE '+match+' ORDER BY u.name,u.id',...(type==='post'?[task.campaign,task.task_key]:[task.campaign,task.title,task.portal,task.due]));
  }
  const announcements=await all("SELECT n.batch,n.title,n.message,t.destination,MIN(n.created) AS created,COUNT(*) AS recipients,COUNT(n.read_at) AS opened FROM pr_notifications n LEFT JOIN pr_notification_targets t ON t.notification=n.id WHERE n.kind='general' GROUP BY n.batch,n.title,n.message,t.destination ORDER BY MIN(n.created) DESC LIMIT 20");
  return {members,receipts,announcements};
 }
 async function general(data){
  if(!validDevice(data.batch))fail('Invalid announcement request.');
  const title=field(data.title,'Title',100),message=field(data.message,'Message',500);
  const destination=data.destination??'inbox';
  if(!['home','submissions','task','inbox'].includes(destination))fail('Choose a notification destination.');
  let project=null,type=null,target=null;
  if(destination==='submissions'&&data.project){
   project=Number(data.project);
   if(!Number.isSafeInteger(project)||!await get('SELECT id FROM campaigns WHERE id=?',project))fail('Choose an available project.');
  }
  if(destination==='task'){
   type=data.taskType;
   const store=taskStore(type),id=Number(data.task);
   if(!store||!Number.isSafeInteger(id)||id<1)fail('Choose an assigned task.');
   target=await get('SELECT t.* FROM '+store.tasks+' t JOIN campaigns c ON c.id=t.campaign WHERE t.id=? AND COALESCE(c.stopped,0)=0'+(type==='post'?" AND t.deleted=0 AND t.task_state='Active'":" AND t.assigned_on IS NOT NULL"),id);
   if(!target||!(deadlineOf(target)>Date.now()))fail('This task is no longer available.',404);
   project=target.campaign;
  }
  const prior=await get('SELECT n.title,n.message,t.destination,t.project FROM pr_notifications n LEFT JOIN pr_notification_targets t ON t.notification=n.id WHERE n.batch=? LIMIT 1',data.batch);
  if(prior){
   if(prior.title!==title||prior.message!==message||(prior.destination||'inbox')!==destination||prior.project!==project)fail('This announcement was already sent.',409);
   return {recipients:Number((await get('SELECT COUNT(*) AS n FROM pr_notifications WHERE batch=?',data.batch)).n)};
  }
  let recipients;
  if(data.audience==='all')recipients=await all("SELECT id FROM users WHERE role='team' AND active=1");
  else if(data.audience==='group')recipients=await all("SELECT u.id FROM users u JOIN team_group_members g ON g.member=u.id WHERE g.group_id=? AND u.role='team' AND u.active=1",Number(data.group));
  else if(data.audience==='members'){
   if(!Array.isArray(data.members)||data.members.length>1000)fail('Select team members.');
   const ids=[...new Set(data.members.map(Number))];
   if(ids.some(id=>!Number.isSafeInteger(id)||id<1))fail('Invalid member.');
   recipients=[];
   for(const id of ids){if(!await get("SELECT id FROM users WHERE id=? AND role='team' AND active=1",id))fail('Choose active members.');recipients.push({id});}
  }else fail('Choose an audience.');
  if(!recipients.length)fail('Choose at least one active member.');
  const requested=recipients.length;
  if(project){
   const allowed=new Set((await all('SELECT member FROM project_members WHERE campaign=?',project)).map(row=>row.member));
   recipients=recipients.filter(row=>allowed.has(row.id));
  }
  if(target){
   const store=taskStore(type);
   const match=type==='post'?"campaign=? AND task_key=? AND deleted=0 AND task_state='Active'":"campaign=? AND title=? AND portal=? AND due=? AND assigned_on IS NOT NULL";
   const tasks=await all('SELECT id,member,due,urgent_deadline,expires_at FROM '+store.tasks+' WHERE '+match+' ORDER BY id DESC',...(type==='post'?[project,target.task_key]:[project,target.title,target.portal,target.due]));
   const assignments=new Map();
   for(const row of tasks)if(deadlineOf(row)>Date.now()&&!assignments.has(row.member))assignments.set(row.member,row.id);
   recipients=recipients.filter(row=>assignments.has(row.id)).map(row=>({...row,task:assignments.get(row.id)}));
  }
  if(!recipients.length)fail('No selected members have access to this destination.');
  for(const {id,task} of recipients)await enqueue(id,'general',title,message,{batch:data.batch,destination,project,type,task});
  return {recipients:recipients.length,skipped:requested-recipients.length};
 }
 async function remindUnopened(data){
  if(!validDevice(data.batch))fail('Invalid reminder request.');
  const type=data.type;
  const store=taskStore(type);
  if(!store)fail('Invalid task.');
  const {receipts}=await adminStatus(type,Number(data.task));
  for(const row of receipts){
   if(!row.active||row.opened)continue;
   const task=await get('SELECT t.*,c.title AS project,c.stopped FROM '+store.tasks+' t JOIN campaigns c ON c.id=t.campaign JOIN project_members p ON p.campaign=t.campaign AND p.member=t.member WHERE t.id=?',row.id);
   if(!task||task.stopped||task.deleted||task.task_state&&task.task_state!=='Active')continue;
   const deadline=deadlineOf(task);
   if(deadline<=Date.now())continue;
   await enqueue(row.member,'reminder','Reminder: assigned task',task.project+' · '+task.title,{type,task:row.id,batch:data.batch});
  }
 }
 async function reminders(){
  const now=Date.now(),today=new Date(now+19800000).toISOString().slice(0,10);
  for(const [type,store] of Object.entries(stores)){
   const post=type==='post';
   const rows=await all('SELECT t.*,c.title AS project FROM '+store.tasks+" t JOIN campaigns c ON c.id=t.campaign JOIN project_members p ON p.campaign=t.campaign AND p.member=t.member JOIN users u ON u.id=t.member WHERE u.active=1 AND COALESCE(c.stopped,0)=0 AND t.due>=? AND t.status IN ('Assigned','Changes requested','Rejected','Submitted','Approved')"+(post?" AND t.deleted=0 AND t.task_state='Active' AND ((SELECT COUNT(*) FROM engagement_submissions s WHERE s.task=t.id AND s.status<>'Rejected')<t.submission_limit OR EXISTS(SELECT 1 FROM engagement_submissions s WHERE s.task=t.id AND s.status='Changes requested'))":" AND t.status IN ('Assigned','Changes requested','Rejected') AND t.assigned_on IS NOT NULL"),today);
   for(const row of rows){
    const deadline=deadlineOf(row);
    if(!Number.isFinite(deadline)||deadline<=now||deadline-now>2*3600000||row.start_date>today)continue;
    const key=String(deadline);
    if(await get('SELECT id FROM pr_notifications WHERE '+store.column+'=? AND reminder_key=?',row.id,key))continue;
    await enqueue(row.member,'reminder','Task deadline approaching',row.project+' · '+row.title+' · Due within 2 hours',{type,task:row.id,reminderKey:key});
    await run('UPDATE workspace_revision SET version=version+1 WHERE slot=1');
   }
  }
 }
 let running=false;
 async function drain(){
  if(running)return;running=true;
  try{
   const jobs=await db.transaction(async()=>{
    const rows=await all("SELECT j.notification,j.device,j.attempts,d.endpoint,d.p256dh,d.auth,n.title,n.message,n.kind,COALESCE(p.urgent_deadline,l.urgent_deadline) AS urgent_deadline FROM pr_push_delivery j JOIN pr_notifications n ON n.id=j.notification JOIN pr_push_devices d ON d.device=j.device AND d.member=n.member JOIN users u ON u.id=n.member LEFT JOIN engagement_tasks p ON p.id=n.post_task LEFT JOIN tasks l ON l.id=n.link_task WHERE j.status IN ('queued','sending') AND j.next_at<=? AND u.active=1 AND d.endpoint IS NOT NULL AND d.permission='granted' ORDER BY j.next_at LIMIT 30",Date.now());
    for(const row of rows)await run("UPDATE pr_push_delivery SET status='sending',attempts=attempts+1,next_at=? WHERE notification=? AND device=?",Date.now()+60000,row.notification,row.device);
    return rows;
   });
   await Promise.all(jobs.map(async row=>{
    const current=await get("SELECT d.endpoint FROM pr_push_devices d JOIN users u ON u.id=d.member JOIN pr_notifications n ON n.member=u.id JOIN pr_push_delivery j ON j.notification=n.id AND j.device=d.device WHERE n.id=? AND d.device=? AND j.status='sending' AND u.active=1 AND d.permission='granted'",row.notification,row.device);
    if(current?.endpoint!==row.endpoint)return;
    try{
     await send({endpoint:row.endpoint,keys:{p256dh:row.p256dh,auth:row.auth}},JSON.stringify({id:row.notification,title:row.title,body:row.message,kind:row.kind,urgent:row.kind!=='general'&&Boolean(row.urgent_deadline)}),{TTL:86400,timeout:10000,vapidDetails:{subject,publicKey:keys.public_key,privateKey:keys.private_key}});
     await run("UPDATE pr_push_delivery SET status='accepted' WHERE notification=? AND device=?",row.notification,row.device);
    }catch(error){
     if([404,410].includes(error.statusCode))await db.transaction(async()=>{await run('DELETE FROM pr_push_delivery WHERE device=?',row.device);await run("UPDATE pr_push_devices SET endpoint=NULL,p256dh=NULL,auth=NULL WHERE device=? AND endpoint=?",row.device,row.endpoint);});
     else await run('UPDATE pr_push_delivery SET status=?,next_at=? WHERE notification=? AND device=?',row.attempts>=4||[400,401,403].includes(error.statusCode)?'failed':'queued',Date.now()+Math.min(3600000,60000*2**row.attempts),row.notification,row.device);
    }
   }));
  }catch{console.warn('Notification delivery pending. Will retry.');}finally{running=false;}
 }
 return {enqueue,taskEvent,register,testDevice,unread,inbox,markRead,opened,adminStatus,general,remindUnopened,reminders,drain,logout:(user,device)=>validDevice(device)?run('DELETE FROM pr_push_devices WHERE member=? AND device=?',user.id,device):null};
}
