import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import sharp from 'sharp';
import { studio } from '../test-support/studio.mjs';

// Generate real screenshots to exercise image validation and storage.
async function screenshot(author,comment='Great post!',dark=false,format='png'){
 const image=await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="840" height="310">
  <rect width="100%" height="100%" fill="${dark?'#151515':'#fff'}"/>
  <g font-family="Arial, sans-serif" font-size="36" fill="${dark?'white':'black'}">
   <text x="85" y="82" font-weight="bold">${author}  2h</text>
   <text x="85" y="145">${comment}</text>
   <text x="85" y="215" font-size="30">Reply</text>
  </g></svg>`)).toFormat(format).toBuffer();
 return 'data:image/'+format+';base64,'+image.toString('base64');
}

async function setup(t,options){
 const server=await studio(options);
 t.after(server.close);
 async function call(id,path,body,status=200){
  const response=await server.api(id,path,body);
  const value=await response.json();
  assert.equal(response.status,status,path+' '+(value.error||''));
  return value;
 }
 return {...server,call};
}

test('startup archives old removed profiles and retains active and restorable members',async t=>{
 const {db,close,api}=await studio({initialSql:`
  CREATE TABLE users(id INTEGER PRIMARY KEY,name TEXT NOT NULL UNIQUE,role TEXT NOT NULL,password TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,email TEXT,firebase_uid TEXT);
  INSERT INTO users VALUES
   (41,'Removed','team','',0,NULL,NULL),
   (42,'Restorable','team','',0,'restore@example.com',NULL),
   (43,'Legacy','team','',1,NULL,NULL),
   (44,'Existing admin','admin','',0,NULL,NULL);
  CREATE TABLE sessions(token TEXT PRIMARY KEY,"user" INTEGER NOT NULL REFERENCES users(id),expires INTEGER NOT NULL);
  INSERT INTO sessions VALUES('removed',41,0),('other',43,0);
 `});
 t.after(close);
 assert.deepEqual(db.prepare('SELECT id FROM users WHERE id>=41 ORDER BY id').all().map(r=>r.id),[41,42,43,44]);
 assert.deepEqual(db.prepare('SELECT token FROM sessions').all().map(r=>r.token),['other']);
 const state=await (await api(1,'state')).json();
 assert.ok(state.members.some(m=>m.id===41&&m.active===0&&m.archived_at));
 assert.ok(state.members.some(m=>m.id===42&&m.active===0));
 assert.ok(state.members.some(m=>m.id===43&&m.email===null));
 const restore={member:41,confirmation:'Removed',email:'',archived_at:state.members.find(m=>m.id===41).archived_at};
 assert.equal((await api(1,'restoreMember',restore)).status,200);
 const legacy=db.prepare('SELECT active,archived_at FROM users WHERE id=41').get();
 assert.equal(legacy.active,0);
 assert.equal(legacy.archived_at,null);
 assert.equal((await api(1,'memberAccess',{member:41,active:true})).status,409);
 assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('only an admin can archive a matching account and the old delete action archives safely',async t=>{
 const {call,db}=await setup(t);
 const deletion={member:2,confirmation:'Riya Gupta',email:'riya@example.com'};
 db.prepare("UPDATE users SET firebase_uid='old-google-id' WHERE id=2").run();
 await call(1,'deleteMember',deletion,409);
 await call(1,'deleteMember',{member:1,email:'admin@example.com',confirmation:'Admin'},409);
 await call(1,'archiveMember',{member:1,email:'admin@example.com',confirmation:'Admin'},409);
 await call(1,'teamGroup',{name:'Group',members:[2,3]});
 await call(1,'engagementTask',timedTask);
 await call(1,'urgentTask',{...timedTask,kind:'link'});
 db.exec("INSERT INTO link_drafts VALUES(2,10,'[]')");
 await call(1,'memberAccess',{member:2,active:false});
 await call(2,'state',undefined,401);
 await call(3,'deleteMember',deletion,403);
 await call(3,'archiveMember',deletion,403);
 await call(1,'deleteMember',{...deletion,email:'old@example.com'},409);
 await call(1,'deleteMember',{...deletion,confirmation:'Dev'},409);
 await call(1,'memberAccess',{member:2,active:true});
 await call(1,'deleteMember',deletion,409);
 await call(1,'memberAccess',{member:2,active:false});
 await call(1,'deleteMember',deletion);
 const archived=db.prepare('SELECT active,archived_at,firebase_uid FROM users WHERE id=2').get();
 assert.equal(archived.active,0);
 assert.ok(archived.archived_at);
 assert.equal(archived.firebase_uid,'old-google-id');
 for(const table of ['tasks','engagement_tasks','project_members','team_group_members','link_drafts']){
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM '+table+' WHERE member=2').get().n>0);
 }
 const state=await call(1,'state');
 assert.ok(state.members.some(m=>m.id===2&&m.archived_at&&!m.active));
 assert.equal(state.availability[2],undefined);
 assert.ok(!state.bookings.some(row=>row.member===2));
 assert.equal((await call(3,'state')).engagementTasks.length,1);
 assert.ok((await call(1,'profile?member=2')).archived_at);
 await call(1,'memberAccess',{member:2,active:true},409);
 await call(1,'members',{member:2,email:'new@example.com'},400);
 await call(1,'members',{name:deletion.confirmation,email:deletion.email},409);
 await call(2,'state',undefined,401);
 assert.equal(db.prepare('SELECT firebase_uid FROM users WHERE email=?').get(deletion.email).firebase_uid,'old-google-id');
 await call(1,'archiveMember',deletion);
 assert.equal(db.prepare('SELECT archived_at FROM users WHERE id=2').get().archived_at,archived.archived_at);
 assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});

const timedTask={campaign:10,title:'Timed post',portal:'Instagram',targetUrl:'https://www.instagram.com/p/example/',
 submissionLimit:3,commentsPerId:1,members:[2,3],expiryMode:'hours',expiryHours:'25'};

test('Instagram username quotas multiply once and preserve earlier assignments and earnings',async t=>{
 const {call,today}=await setup(t);
 const draft={campaign:10,title:'Two accounts',portal:'Instagram',targetUrl:'https://www.instagram.com/p/example/',
  startDate:today,endDate:today,submissionMode:'screenshot',members:[2,3],commentsPerId:2,taskPay:'2.50'};
 const legacy={...draft,submissionLimit:2};
 const old=await call(1,'engagementTask',legacy);
 const fresh={...draft,usernamesPerMember:2};
 const {taskKey}=await call(1,'engagementTask',fresh);
 const tasks=async(id,key)=>(await call(id,'state')).engagementTasks.filter(t=>t.task_key===key);
 assert.equal((await tasks(1,taskKey)).reduce((n,t)=>n+t.submission_limit,0),8);
 const [row]=await tasks(2,taskKey);
 assert.equal(row.username_limit,2);
 assert.equal(row.submission_limit,4);
 await call(1,'editEngagementTask',{...fresh,taskKey,title:'Renamed'});
 assert.equal((await tasks(2,taskKey))[0].submission_limit,4);
 await call(2,'saveProfile',{mobile:'',accounts:['alpha','beta','gamma','delta'].map(username=>({platform:'Instagram',username}))});
 const submit=async(username,text,status=200)=>call(2,'submitEngagement',{task:row.id,username,screenshot:await screenshot(username,text)},status);
 const {proof}=await submit('alpha','one');
 await call(3,'saveProfile',{mobile:'',accounts:[{platform:'Instagram',username:'Alpha'}]});
 await call(3,'submitEngagement',{task:(await tasks(3,taskKey))[0].id,username:'Alpha',screenshot:await screenshot('Alpha','shared')},409);
 await call(1,'reviewEngagement',{submission:proof.id,status:'Approved'});
 const {proof:second}=await submit('beta','two');
 const move={submission:second.id,username:'gamma',screenshot:await screenshot('gamma','replacement')};
 await call(2,'editEngagement',{...move,submission:proof.id},409);
 const moved=await call(2,'editEngagement',move);
 assert.equal(moved.proof.id,second.id);
 assert.deepEqual(moved.commentAccounts.map(a=>a.usage[taskKey]||0),[1,0,1,0]);
 await call(2,'editEngagement',{submission:second.id,username:'beta',screenshot:await screenshot('beta','two')});
 const {proof:third}=await submit('alpha','three');
 await submit('alpha','over limit',409);
 await call(2,'editEngagement',{...move,username:'alpha'},409);
 await call(2,'editEngagement',{submission:third.id,username:'gamma',screenshot:await screenshot('gamma','third account')});
 await call(1,'editEngagementTask',{...fresh,taskKey,usernamesPerMember:1,commentsPerId:4});
 await call(1,'editEngagementTask',{...fresh,taskKey});
 await submit('delta','four');
 await submit('alpha','five',409);
 await call(2,'editEngagement',{submission:second.id,username:'alpha',screenshot:await screenshot('alpha','again')});
 await call(2,'editEngagement',{submission:second.id,username:'beta',screenshot:await screenshot('beta','two')});
 await call(1,'editEngagementTask',{...legacy,taskKey:old.taskKey,title:'Original'});
 assert.equal((await tasks(2,old.taskKey))[0].submission_limit,2);
 assert.equal((await call(1,'finance?project=10')).earned,250);
});

test('archiving preserves work, screenshot files, salary claims, and finance totals',async t=>{
 const {db,call}=await setup(t);
 await call(1,'engagementTask',timedTask);
 await call(1,'urgentTask',{...timedTask,kind:'link'});
 db.exec(`
  CREATE TABLE queued_files(public_id TEXT);
  CREATE TRIGGER record_cleanup AFTER INSERT ON proof_cleanup BEGIN
   INSERT INTO queued_files(public_id) VALUES(NEW.public_id);
  END;
  INSERT INTO submissions(task,link,canonical,summary,status,approved_month)
   SELECT id,'https://example.com/post'||member,'post'||member,'','Approved','2026-10' FROM tasks;
  INSERT INTO engagement_submissions(task,format,evidence,evidence_hash,status,approved_month,awarded_paise,cloud_id)
   SELECT id,'screenshot','proof','hash'||member,'Approved','2026-10',500,'file-'||member FROM engagement_tasks;
  INSERT INTO engagement_submissions(task,format,evidence,evidence_hash,status,cloud_id)
   SELECT id,'screenshot','proof','other'||member,'Rejected','shared' FROM engagement_tasks;
  INSERT INTO salary_months VALUES(2,'2026-10',2,750),(3,'2026-10',2,750);
  INSERT INTO salary_claims VALUES('paid',2,'2026-11-01','Paid','Bank','Holder','12345678','TEST0000123','Branch');
  INSERT INTO salary_claim_months VALUES(2,'2026-10','paid',2,750);
  INSERT INTO team_mail(request_id,author,fingerprint,created,sender,reply_to,audience,recipients,subject,message,status)
   VALUES('notice',1,'unused','2026-11-01','mail','reply','Team',
   '[{"id":2,"name":"Riya Gupta","email":"riya@example.com"},{"id":3,"name":"Dev","email":"dev@example.com"}]','Test','Test','accepted');
  UPDATE users SET mobile='1234567890',social_accounts='[]' WHERE id=2;
 `);
 const before=await call(1,'finance?project=10');
 assert.equal(before.earned,1500);
 assert.equal(before.paid,750);
 await call(1,'archiveMember',{member:2,email:'riya@example.com',confirmation:'Riya Gupta'});
 const state=await call(1,'state');
 assert.ok(state.members.find(m=>m.id===2).archived_at);
 assert.equal(state.members.find(m=>m.id===2).active,0);
 assert.equal(db.prepare("SELECT COUNT(*) AS n FROM engagement_submissions WHERE cloud_id='file-2'").get().n,1);
 assert.deepEqual(state.submissions.map(row=>row.member).sort(),[2,3]);
 assert.deepEqual(state.engagementSubmissions.map(row=>row.member).sort(),[2,2,3,3]);
 assert.ok(state.claims.some(row=>row.member===2||row.name==='Riya Gupta'));
 await call(2,'state',undefined,401);
 await call(1,'memberAccess',{member:2,active:true},409);
 await call(1,'engagementTask',{...timedTask,members:[2]},400);
 for(const table of ['salary_months','salary_claim_months','salary_claims']){
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM '+table+' WHERE member=2').get().n,1);
 }
 assert.equal(db.prepare('SELECT paise FROM salary_months WHERE member=3').get().paise,750);
 assert.deepEqual(db.prepare('SELECT public_id FROM queued_files').all().map(r=>r.public_id),[]);
 const recipients=JSON.parse(db.prepare('SELECT recipients FROM team_mail').get().recipients);
 assert.deepEqual(recipients,[{id:2,name:'Riya Gupta',email:'riya@example.com'},{id:3,name:'Dev',email:'dev@example.com'}]);
 const finance=await call(1,'finance?project=10');
 assert.equal(finance.earned,1500);
 assert.equal(finance.paid,750);
 const restore={member:2,email:'riya@example.com',confirmation:'Riya Gupta',archived_at:state.members.find(m=>m.id===2).archived_at};
 await call(3,'restoreMember',restore,403);
 await call(1,'restoreMember',{...restore,email:'wrong@example.com'},409);
 await call(1,'restoreMember',restore);
 await call(1,'restoreMember',restore,409);
 await call(2,'state',undefined,401);
 const restored=await call(1,'state');
 const account=restored.members.find(m=>m.id===2);
 assert.equal(account.active,1);
 assert.equal(account.archived_at,null);
 assert.equal(account.email,restore.email);
 assert.deepEqual(restored.engagementSubmissions.map(s=>s.id).sort(),state.engagementSubmissions.map(s=>s.id).sort());
 assert.equal(db.prepare("SELECT COUNT(*) AS n FROM engagement_submissions WHERE cloud_id='file-2'").get().n,1);
 const after=await call(1,'finance?project=10');
 assert.equal(after.earned,finance.earned);
 assert.equal(after.paid,finance.paid);
 assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('assignment changes skip revoked members and retain their earlier proof and memberships',async t=>{
 const {call,db,today}=await setup(t);
 const {taskKey}=await call(1,'engagementTask',timedTask);
 const task=db.prepare('SELECT id FROM engagement_tasks WHERE task_key=? AND member=3').get(taskKey);
 db.prepare("INSERT INTO engagement_submissions(task,format,evidence,evidence_hash,status) VALUES(?,'screenshot','photo','proof','Approved')").run(task.id);
 await call(1,'teamGroup',{name:'Social',members:[2,3]});
 const groupId=db.prepare("SELECT id FROM team_groups WHERE name='Social'").get().id;
 await call(1,'memberAccess',{member:3,active:false});
 await call(1,'teamGroup',{name:'New group',members:[3]},400);
 await call(1,'editProject',{campaign:20,month:today.slice(0,7),taskBased:true,members:[3]},400);
 await call(1,'engagementTask',{...timedTask,members:[3]},400);
 await call(1,'editEngagementTask',{...timedTask,taskKey,members:[2],instructions:'Updated'});
 await call(1,'teamGroup',{groupId,name:'Social',members:[2]});
 await call(1,'editProject',{campaign:10,month:today.slice(0,7),taskBased:true,members:[]});
 const admin=await call(1,'state');
 assert.ok(admin.teamGroups.find(group=>group.id===groupId).members.includes(3));
 assert.ok(admin.campaigns.find(project=>project.id===10).roster.includes(3));
 assert.ok(admin.engagementTasks.some(row=>row.id===task.id&&row.member===3));
 assert.equal(admin.engagementSubmissions.find(proof=>proof.task===task.id).status,'Approved');
});

test('urgent links and posts use the chosen active project members only',async t=>{
 const {call}=await setup(t);
 for(const kind of ['post','link']){
  const draft={...timedTask,kind,members:['2','2']};
  await call(1,'urgentTask',{...draft,members:[]},400);
  await call(1,'urgentTask',{...draft,campaign:20,members:[2,3]},400);
  await call(1,'urgentTask',draft);
 }
 const chosen=await call(2,'state'),other=await call(3,'state');
 assert.equal(chosen.tasks.length,1);
 assert.equal(chosen.engagementTasks.length,1);
 assert.equal(other.tasks.length+other.engagementTasks.length,0);
 await call(1,'memberAccess',{member:3,active:false});
 await call(1,'urgentTask',{...timedTask,kind:'link'},400);
});

test('elapsed hours use one deadline for all members, preserved on edit and bounded by project dates',async t=>{
 const {call,db,today}=await setup(t);
 const before=Date.now();
 const {taskKey}=await call(1,'engagementTask',timedTask);
 const after=Date.now();
 const [task]=(await call(2,'state')).engagementTasks;
 const created=Date.parse(task.expires_at)-25*3600000;
 assert.ok(created>=before && created<=after);
 assert.equal(task.urgent_deadline,null);
 assert.equal((await call(3,'state')).engagementTasks[0].expires_at,task.expires_at);
 await call(1,'editEngagementTask',{...timedTask,taskKey,expiryMode:'keep',expiryHours:undefined,instructions:'Read the post.'});
 assert.equal((await call(2,'state')).engagementTasks[0].expires_at,task.expires_at);
 await call(1,'editEngagementTask',{...timedTask,taskKey,expiryMode:'date',startDate:today,endDate:today});
 assert.equal((await call(2,'state')).engagementTasks[0].expires_at,null);
 for(const expiryHours of [0,-1,1.5,undefined,'abc'])await call(1,'engagementTask',{...timedTask,expiryHours},400);
 db.prepare('UPDATE campaigns SET end_date=? WHERE id=10').run(today);
 await call(1,'engagementTask',timedTask,400);
 await call(1,'urgentTask',{...timedTask,kind:'link'},400);
});

test('expired posts and urgent links leave the task lists but retain private project history',async t=>{
 const {call,db}=await setup(t);
 await call(1,'urgentTask',{...timedTask,kind:'post'});
 await call(1,'urgentTask',{...timedTask,kind:'link'});
 const {tasks:[link],engagementTasks:[post]}=await call(2,'state');
 for(const task of [link,post]){
  assert.ok(task.urgent_deadline);
  assert.ok(Date.parse(task.expires_at)>Date.now()+24*3600000);
 }
 db.prepare("INSERT INTO submissions(task,link,canonical,summary) VALUES(?,'https://example.com','example.com','')").run(link.id);
 db.prepare("INSERT INTO engagement_submissions(task,format,evidence,evidence_hash,status,username,comment_text) VALUES(?,'screenshot','photo','hash','Approved','@riya','Nice')").run(post.id);
 db.exec("UPDATE engagement_tasks SET expires_at='2000-01-01T00:00:00Z'; UPDATE tasks SET expires_at='2000-01-01T00:00:00Z'");
 const member=await call(2,'state');
 assert.equal(member.tasks.length+member.engagementTasks.length,0);
 assert.equal(member.submissions[0].status,'Submitted');
 assert.equal(member.engagementSubmissions[0].status,'Approved');
 for(const row of [member.submissions[0],member.engagementSubmissions[0]]){
  assert.equal(row.member,2);
  assert.equal(row.campaign,10);
  assert.equal(row.campaignTitle,'Summer campaign');
 }
 const other=await call(3,'state');
 assert.equal(other.submissions.length+other.engagementSubmissions.length,0);
 const admin=await call(1,'state');
 assert.equal(admin.tasks.length+admin.engagementTasks.length,4);
 await call(2,'submitEngagement',{task:post.id,username:'@riya'},409);
 await call(2,'submit',{task:link.id,link:'https://www.instagram.com/p/example/'},409);
});

test('admins can add, edit and clear instructions on every assigned copy of a post task',async t=>{
 const {call,today}=await setup(t);
 const draft={campaign:10,title:'Post review',portal:'Instagram',targetUrl:'https://www.instagram.com/p/example/',
  startDate:today,endDate:today,submissionLimit:2,members:[2]};
 const instructions='Read the whole post.\nInclude your username & full comment in the screenshot.';
 const {taskKey}=await call(1,'engagementTask',{...draft,instructions});
 const tasks=async id=>(await call(id,'state')).engagementTasks.filter(t=>t.task_key===taskKey);
 assert.equal((await tasks(2))[0].instructions,instructions);
 assert.equal((await tasks(3)).length,0);
 const edit={...draft,taskKey,members:[2,3]};
 await call(2,'editEngagementTask',{...edit,instructions:'Changed'},403);
 await call(1,'editEngagementTask',{...edit,instructions:'x'.repeat(1501)},400);
 await call(1,'editEngagementTask',{...edit,instructions:[]},400);
 await call(1,'editEngagementTask',edit);
 assert.equal((await tasks(3))[0].instructions,instructions);
 await call(1,'editEngagementTask',{...edit,instructions:'  Show your full comment.  '});
 for(const id of [2,3])assert.equal((await tasks(id))[0].instructions,'Show your full comment.');
 await call(1,'editEngagementTask',{...edit,instructions:''});
 assert.deepEqual((await tasks(1)).map(t=>t.instructions),['','']);
});

test('binary proof uploads require a saved account and return the saved workspace row',async t=>{
 const {call,today,db}=await setup(t,{scan:true});
 const {taskKey}=await call(1,'engagementTask',{campaign:10,title:'Comments',portal:'Instagram',
  targetUrl:'https://www.instagram.com/p/example/',startDate:today,endDate:today,submissionLimit:3,commentsPerId:2,members:[2]});
 const task=db.prepare('SELECT id FROM engagement_tasks WHERE member=2 AND task_key=?').get(taskKey).id;
 await call(2,'saveProfile',{mobile:'',accounts:[{platform:'Instagram',username:'@Demo'},{platform:'Instagram',username:'Other'}]});
 const form=new FormData();
 const image=await sharp({create:{width:1170,height:2532,channels:3,background:'white'}}).png({compressionLevel:0}).toBuffer();
 assert.ok(image.length>2*1024*1024);
 form.set('task',String(task));
 form.set('username','@Demo');
 form.set('preparedProof','forged');
 form.set('screenshotFile',new Blob([image],{type:'image/jpeg'}),'proof.jpg');
 await call(2,'submitEngagement',form,400);
 form.set('screenshotFile',new Blob([Buffer.alloc(15*1024*1024+1)],{type:'image/png'}),'proof.png');
 await call(2,'submitEngagement',form,400);
 form.set('screenshotFile',new Blob([image],{type:'image/png'}),'proof.png');
 await call(2,'saveProfile',form,415);
 form.set('username','Unknown');
 await call(2,'submitEngagement',form,403);
 form.set('username','@Demo');
 const truncated=image.subarray(0,Math.floor(image.length/2));
 form.set('screenshotFile',new Blob([truncated],{type:'image/png'}),'broken.png');
 const {pngRetry}=await call(2,'submitEngagement',form,422);
 assert.match(pngRetry,/^[a-f0-9]{48}$/);
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM engagement_submissions WHERE task=?').get(task).n,0);
 form.set('pngRetry',pngRetry);
 form.set('screenshotFile',new Blob([image],{type:'image/png'}),'proof.png');
 form.set('username','Other');
 await call(2,'submitEngagement',form,409);
 form.set('username','@Demo');
 const result=await call(2,'submitEngagement',form);
 const hashes=db.prepare('SELECT image_hash,evidence_hash FROM engagement_submissions WHERE task=?').get(task);
 const {createHash}=await import('node:crypto');
 assert.equal(hashes.image_hash,createHash('sha256').update(truncated).digest('hex'));
 assert.equal(hashes.evidence_hash,createHash('sha256').update(image).digest('hex'));
 await call(2,'submitEngagement',form,409);
 form.delete('pngRetry');
 const view=await call(2,'state');
 assert.equal(result.accountUsage,1);
 assert.equal(result.proof.comment_text,'Amazing');
 assert.equal(result.proof.evidence,null);
 assert.deepEqual(result.proof,view.engagementSubmissions[0]);
 assert.equal(result.proof.task_status,'Submitted');
 assert.equal(result.proof.cloud_id,undefined);
 form.set('username','Unknown');
 await call(2,'submitEngagement',form,403);
 form.delete('username');
 form.delete('task');
 form.set('submission',String(result.proof.id));
 const edited=await call(2,'editEngagement',form);
 assert.equal(edited.accountUsage,1);
 assert.equal(db.prepare('SELECT image_hash FROM engagement_submissions WHERE id=?').get(result.proof.id).image_hash,hashes.image_hash);
 assert.deepEqual(edited.proof,(await call(2,'state')).engagementSubmissions[0]);
 db.prepare('UPDATE campaigns SET stopped=1 WHERE id=10').run();
 await call(2,'editEngagement',form,409);
});

test('post proofs require a profile handle and screenshot and enforce the shared per-task cap atomically',async t=>{
 const {db,today,call,api}=await setup(t,{scan:true});
 const draft={campaign:10,title:'Comments',portal:'Instagram',targetUrl:'https://www.instagram.com/p/example/',
  startDate:today,endDate:today,submissionMode:'screenshot',submissionLimit:6,commentsPerId:2,members:[2,3],taskPay:'4.35'};
 await call(1,'engagementTask',{...draft,commentsPerId:0},400);
 const {taskKey}=await call(1,'engagementTask',draft);
 const rows=db.prepare('SELECT id FROM engagement_tasks ORDER BY member').all();
 const task=rows[0].id;
 await call(2,'saveProfile',{mobile:'',accounts:[{platform:'Instagram',username:'@Demo'},{platform:'YouTube',username:'video'}]});
 await call(3,'saveProfile',{mobile:'',accounts:[{platform:'Instagram',username:'DEMO'}]});
 const proof={task,username:'@Demo',screenshot:await screenshot('Demo')};
 await call(2,'submitEngagement',{task,username:proof.username},400);
 await call(2,'submitEngagement',{...proof,username:''},400);
 await call(2,'submitEngagement',{...proof,username:'video'},403);
 await call(2,'submitEngagement',{...proof,username:'fake'},403);
 await call(2,'submitEngagement',proof);
 const submission=db.prepare('SELECT id FROM engagement_submissions').get().id;
 await call(2,'editEngagement',{submission,username:'other'},403);
 await call(2,'editEngagement',{submission});
 const simultaneous=await Promise.all([api(2,'submitEngagement',proof),api(2,'submitEngagement',proof)]);
 assert.deepEqual(simultaneous.map(response=>response.status).sort(),[200,409]);
 const blocked=await call(3,'submitEngagement',{...proof,task:rows[1].id,username:'DEMO'},409);
 assert.match(blocked.error,/already made 2 comments/);
 assert.equal((await call(3,'state')).commentAccounts[0].usage[taskKey],2);
 await call(1,'editEngagementTask',{...draft,taskKey,commentsPerId:1},409);
 await call(1,'reviewEngagement',{submission,status:'Approved'});
 const corrected='https://www.instagram.com/reels/Corrected/';
 await call(1,'editEngagementTask',{...draft,taskKey,submissionMode:'link_only'},409);
 await call(1,'editEngagementTask',{...draft,taskKey,taskPay:'20',targetUrl:corrected});
 assert.deepEqual(db.prepare('SELECT target_url FROM engagement_tasks').all().map(t=>t.target_url),[corrected,corrected]);
 assert.equal(db.prepare('SELECT status FROM engagement_submissions WHERE id=?').get(submission).status,'Approved');
 assert.equal((await call(1,'finance?project=10')).earned,435);
 await call(1,'reviewEngagement',{submission,status:'Rejected',feedback:'Incorrect'});
 assert.equal((await call(1,'finance?project=10')).earned,0);
 await call(2,'submitEngagement',proof);
 await call(1,'engagementTask',{...draft,title:'Another task',commentsPerId:1,submissionMode:'both'});
 const next=db.prepare('SELECT MAX(id) AS id FROM engagement_tasks WHERE member=2').get().id;
 assert.equal(db.prepare('SELECT submission_mode FROM engagement_tasks WHERE id=?').get(next).submission_mode,'screenshot');
 // Older Instagram tasks may still be set to require both a link and a screenshot.
 db.prepare("UPDATE engagement_tasks SET submission_mode='both' WHERE id=?").run(next);
 const nextProof={...proof,task:next};
 await call(2,'submitEngagement',nextProof);
 const saved=(await call(2,'state')).engagementSubmissions.find(row=>row.task===next);
 assert.equal(saved.format,'screenshot');
 assert.equal(saved.link,null);
 await call(2,'editEngagement',{submission:saved.id});
 assert.match((await call(2,'submitEngagement',nextProof,409)).error,/already made 1 comment/);
 await call(2,'saveProfile',{mobile:'',accounts:[]});
 assert.equal((await call(1,'state')).engagementSubmissions[0].username,'@Demo');
});

test('requested changes can transfer a full task slot to another saved Instagram account',async t=>{
 const {today,call}=await setup(t,{scan:true});
 const {taskKey}=await call(1,'engagementTask',{campaign:10,title:'Correction',portal:'Instagram',
  targetUrl:'https://instagram.com/p/demo/',startDate:today,endDate:today,submissionMode:'screenshot',
  submissionLimit:1,commentsPerId:1,members:[2,3]});
 const profile={mobile:'',accounts:['first','second','busy'].map(username=>({platform:'Instagram',username}))};
 await call(2,'saveProfile',profile);
 await call(3,'saveProfile',profile);
 const post=async(member,username)=>call(member,'submitEngagement',{task:(await call(member,'state')).engagementTasks[0].id,username,screenshot:await screenshot(username)});
 await post(3,'busy');
 const {proof}=await post(2,'first');
 const edit={submission:proof.id,username:'second',screenshot:await screenshot('second')};
 await call(2,'editEngagement',{...edit,screenshot:await screenshot('first')},422);
 await call(1,'reviewEngagement',{submission:proof.id,status:'Changes requested',feedback:'Use correct ID'});
 await call(2,'editEngagement',{...edit,username:'busy'},409);
 await call(2,'editEngagement',{...edit,username:'unknown'},403);
 await call(2,'editEngagement',{...edit,screenshot:undefined},422);
 const result=await call(2,'editEngagement',edit);
 assert.equal(result.proof.id,proof.id);
 assert.equal(result.proof.status,'Submitted');
 assert.equal(result.proof.username,'second');
 assert.equal(result.commentAccounts[0].usage[taskKey],undefined);
 assert.equal(result.commentAccounts[1].usage[taskKey],1);
 assert.equal((await call(2,'state')).engagementSubmissions.length,1);
});

test('verified screenshots ignore forged fields and preserve server transcription',async t=>{
 const {db,today,api,call}=await setup(t,{scan:true});
 const {taskKey}=await call(1,'engagementTask',{campaign:10,title:'Comment',portal:'Instagram',
  targetUrl:'https://instagram.com/p/demo/',startDate:today,endDate:today,submissionMode:'screenshot',
  submissionLimit:3,commentsPerId:1,members:[2]});
 const username='@riya.office';
 await call(2,'saveProfile',{mobile:'',accounts:[{platform:'Instagram',username},{platform:'Instagram',username:'@Other'}]});
 const task=(await call(2,'state')).engagementTasks[0].id;
 const forged={task,username,comment_text:'Made up',preparedProof:{comment:'Made up',accountKey:'riya.office'}};
 const wrong=await screenshot('riya.office','Amazing');
 await call(2,'submitEngagement',{...forged,screenshot:'data:image/png;base64,iVBORw0KGgo='},422);
 assert.equal((await call(2,'state')).commentAccounts[0].usage[taskKey],undefined);
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM engagement_submissions').get().n,0);
 await call(2,'submitEngagement',{...forged,screenshot:wrong});
 const saved=(await call(1,'state')).engagementSubmissions[0];
 assert.equal(saved.comment_text,'Amazing');
 const submission=saved.id;
 assert.equal(saved.username,username);
 assert.equal(saved.ocr_review,null);
 await call(2,'editEngagement',{submission,comment_text:'Replacement'});
 assert.equal((await call(2,'state')).engagementSubmissions[0].comment_text,'Amazing');
 const updated='Thank you for sharing!';
 await call(2,'editEngagement',{submission,screenshot:await screenshot('riya.office',updated,false,'jpeg')});
 const view=await call(2,'state');
 assert.equal(view.commentAccounts[0].usage[taskKey],1);
 assert.equal(view.engagementSubmissions[0].comment_text,'Amazing');
 await call(1,'reviewEngagement',{submission,status:'Approved'});
 for(const [path,sheet,column] of [['project-report?project=10','Instagram',11],['member-report?member=2','Post tasks',20]]){
  const response=await api(1,path);
  const book=new ExcelJS.Workbook();
  await book.xlsx.load(await response.arrayBuffer());
  assert.equal(book.getWorksheet(sheet).getRow(2).getCell(column).value||'', 'Amazing');
 }
});

test('urgent posts and existing link-only posts require account and screenshot for new work',async t=>{
 const {db,call,today}=await setup(t);
 const tomorrow=new Date(Date.parse(today)+86400000).toISOString().slice(0,10);
 const draft={campaign:10,kind:'post',portal:'YouTube',title:'Video comment',targetUrl:'https://youtu.be/example',
  deadline:tomorrow+'T12:00',submissionMode:'screenshot',submissionLimit:6,commentsPerId:3,instructions:'Watch the video first.'};
 await call(1,'urgentTask',draft);
 const {engagementTasks}=await call(2,'state');
 assert.equal(engagementTasks[0].instructions,draft.instructions);
 assert.equal(engagementTasks[0].submission_limit,6);
 const proof={task:engagementTasks[0].id,username:'@Video',screenshot:await screenshot('@Video','Thank you for sharing!',true,'webp')};
 await call(2,'submitEngagement',proof,403);
 await call(2,'saveProfile',{mobile:'',accounts:[{platform:'YouTube',username:'@Video'}]});
 await call(2,'submitEngagement',proof);
 assert.equal((await call(2,'state')).engagementSubmissions[0].comment_text,null);
 // Same saved account can use every member slot regardless of the old username cap.
 for(let i=1;i<6;i++)await call(2,'submitEngagement',proof);
 await call(2,'submitEngagement',proof,409);
 db.exec(`INSERT INTO engagement_tasks(id,campaign,member,task_key,portal,title,target_url,due,submission_mode,submission_limit)
  VALUES (40,10,2,'old','YouTube','Video','https://youtu.be/example','2099-03-10','link',5);
  INSERT INTO engagement_submissions(id,task,format,evidence,evidence_hash) VALUES(45,40,'link','https://youtu.be/example?lc=1','hash');`);
 const old={task:40,link:'https://youtu.be/example?lc=2',username:'@Video'};
 await call(2,'submitEngagement',old,400);
 await call(2,'submitEngagement',{task:40,username:'@Video',screenshot:proof.screenshot},400);
 await call(2,'submitEngagement',{...old,screenshot:proof.screenshot});
 await call(2,'editEngagement',{submission:45,username:'@Video',screenshot:proof.screenshot});
 const work=(await call(2,'state')).engagementSubmissions.filter(item=>item.task===40);
 assert.deepEqual(work.map(item=>item.format),['both','both']);
 assert.equal(work[1].evidence,'https://youtu.be/example?lc=1');
 // The disabled proof selector is omitted from urgent Instagram form submissions.
 const {submissionMode,...urgent}=draft;
 await call(1,'urgentTask',{...urgent,portal:'Instagram',targetUrl:'https://instagram.com/p/test/'});
 const instagram=(await call(2,'state')).engagementTasks.find(row=>row.portal==='Instagram');
 assert.equal(instagram.submission_mode,'screenshot');
});

test('Finance separates cash and approved costs, project shares of a paid month, and voided entries',async t=>{
 const {db,today,call}=await setup(t);
 const get=()=>call(1,'finance?project=10');
 const receipt={campaign:10,entryId:randomUUID(),amount:'500.35',postedOn:today,kind:'receipt'};
 const expense={...receipt,entryId:randomUUID(),kind:'expense',note:'Design',amount:'100.10'};
 await call(2,'finance?project=10',undefined,403);
 await call(2,'recordTransaction',receipt,403);
 for(const amount of ['-1','0','0.001','NaN'])await call(1,'recordTransaction',{...receipt,amount},400);
 await call(1,'recordTransaction',{...receipt,postedOn:'2025-02-30'},400);
 await call(1,'recordTransaction',receipt);
 await call(1,'recordTransaction',receipt,409);
 await call(1,'recordTransaction',expense);
 db.exec(`INSERT INTO tasks(id,campaign,member,portal,title,due) VALUES(1,10,2,'Medium','Blog','2025-05-01'),(2,20,2,'Medium','Other','2025-05-01');
  INSERT INTO submissions(task,link,canonical,summary,status,approved_month) VALUES
  (1,'a','a','','Approved','2025-05'),(2,'b','b','','Approved','2025-05'),(1,'c','c','','Rejected',NULL);
  INSERT INTO salary_months VALUES(2,'2025-05',2,500);`);
 const may=await call(1,'finance?project=all&month=2025-05');
 assert.deepEqual([may.earned,may.owed,may.paid],[500,500,0]);
 assert.ok(may.months.includes('2025-05'));
 assert.equal((await call(1,'finance?project=10&month=2025-06')).earned,0);
 await call(1,'finance?project=all&month=2025-13',undefined,400);
 await call(1,'finance?project=all&month=2025-05&day=2025-05-01',undefined,400);
 const pending=await get();
 assert.deepEqual([pending.received,pending.spent,pending.owed,pending.cash,pending.remaining],[50035,10010,250,40025,39775]);
 await call(2,'claimSalary',{month:'2025-05',preference:'Cash'});
 assert.equal((await get()).paid,0);
 const payment={id:db.prepare('SELECT claim_id FROM salary_claims').get().claim_id,date:today,reference:'TXN1234',method:'Cash',paise:500};
 await call(2,'markSalaryPaid',{payments:[payment]},403);
 await call(1,'markSalaryPaid',{payments:[payment,payment]},409);
 assert.equal((await get()).paid,0);
 await call(1,'markSalaryPaid',{payments:[payment]});
 await call(1,'markSalaryPaid',{payments:[payment]},409);
 const monthly=await call(1,'finance?project=10&month=2025-05');
 assert.deepEqual([monthly.costs[0].paid,monthly.owed],[250,0]);
 const paid=await get();
 assert.deepEqual([paid.paid,paid.spent,paid.owed,paid.cash,paid.remaining],[250,10260,0,39775,39775]);
 const all=await call(1,'finance?project=all');
 assert.deepEqual([all.earned,all.paid,all.owed,all.received,all.expenses],[500,500,0,50035,10010]);
 assert.deepEqual(all.costs.map(row=>[row.links,row.proofs,row.earned]),[[2,0,500]]);
 assert.ok(all.entries.every(entry=>entry.campaign===10&&entry.project_name));
 await call(2,'finance?project=all',undefined,403);
 assert.equal((await call(1,'finance?project=20')).received,0);
 await call(2,'voidTransaction',expense,403);
 await call(1,'voidTransaction',{...expense,campaign:20},409);
 await call(1,'voidTransaction',expense);
 assert.equal((await get()).remaining,49785);
 assert.equal((await get()).entries.length,2);
});

test('client workbook combines approved tasks and links on each platform and preserves proof links',async t=>{
 const {db,api}=await setup(t);
 db.exec(`INSERT INTO tasks(id,campaign,member,portal,title,due) VALUES
  (1,10,2,'Instagram','Link','2025-05-01'),(2,10,2,'X / Twitter','Link','2025-05-01'),(3,10,3,'YouTube','Video','2025-05-01');
  INSERT INTO submissions(task,link,canonical,summary,status) VALUES
  (1,'https://instagram.com/example','a','','Approved'),(2,'https://x.com/example','b','','Approved'),
  (1,'hidden','c','','Rejected'),(3,'https://youtube.com/video','d','','Approved');
  INSERT INTO engagement_tasks(id,campaign,task_key,member,portal,title,target_url,due) VALUES
  (8,10,'group1',2,'Instagram','Comment','https://instagram.com/p/test','2025-05-01');
  INSERT INTO engagement_submissions(task,format,evidence,evidence_hash,status,cloud_id,username) VALUES
  (8,'screenshot','https://example.com/image','aa','Approved','asset','@Example'),
  (8,'screenshot','https://example.com/pending','bb','Submitted','other','@Hidden');`);
 const response=await api(1,'project-report?project=10');
 assert.equal(response.status,200);
 const book=new ExcelJS.Workbook();
 await book.xlsx.load(await response.arrayBuffer());
 assert.deepEqual(book.worksheets.map(ws=>ws.name),['Summary','Instagram','X','YouTube']);
 const sheet=book.getWorksheet('Instagram');
 assert.equal(sheet.rowCount,3);
 const row=[sheet.getRow(2),sheet.getRow(3)].find(row=>row.getCell(2).value==='Task');
 assert.equal(row.getCell(4).value,'@Example');
 assert.equal(row.getCell(8).hyperlink,'https://example.com/image');
 assert.equal(book.worksheets[0].lastRow.getCell(4).value,4);
});

test('existing accounts can share a name while email stays unique',async t=>{
 const {api,db,close}=await studio({initialSql:`
  CREATE TABLE users(id INTEGER PRIMARY KEY,name TEXT NOT NULL UNIQUE,role TEXT NOT NULL,password TEXT NOT NULL,email TEXT);
  INSERT INTO users VALUES(41,'Riya Gupta','team','','first@example.com');
  CREATE TABLE reference_check(member INTEGER REFERENCES users(id));
  INSERT INTO reference_check VALUES(41);
 `});
 t.after(close);
 assert.equal((await api(1,'members',{name:'Riya Gupta',email:'another@example.com'})).status,200);
 assert.equal((await api(1,'members',{name:'Different',email:'ANOTHER@example.com'})).status,409);
 assert.equal(db.prepare("SELECT count(*) AS n FROM users WHERE name='Riya Gupta'").get().n,3);
 assert.equal(db.prepare('SELECT email FROM reference_check JOIN users ON member=id').get().email,'first@example.com');
 assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('team membership is exclusive and released on removal or deletion',async t=>{
 const {call}=await setup(t);
 await call(1,'teamGroup',{name:'Alpha',members:[2]});
 await call(1,'teamGroup',{name:'Beta',members:[3,2]},409);
 const [alpha]=(await call(1,'state')).teamGroups;
 await call(1,'teamGroup',{name:'Beta',members:[3]});
 await call(1,'teamGroup',{groupId:alpha.id,name:'Changed',members:[3]},409);
 const groups=(await call(1,'state')).teamGroups;
 assert.deepEqual(groups.map(g=>[g.name,g.members]),[['Alpha',[2]],['Beta',[3]]]);
 await call(1,'deleteTeamGroup',{groupId:groups[1].id});
 await call(1,'teamGroup',{groupId:alpha.id,name:'Alpha',members:[2,3]});
 await call(1,'teamGroup',{groupId:alpha.id,name:'Alpha',members:[3]});
 await call(1,'teamGroup',{name:'Gamma',members:[2]});
});

test('only admins see the member directory with Instagram handles',async t=>{
 const {call}=await setup(t);
 await call(2,'saveProfile',{mobile:'',accounts:[
  {platform:'Instagram',username:'@first'},{platform:'Instagram',username:'second'},
  {platform:'Facebook',username:'other'}
 ]});
 const admin=await call(1,'state');
 const member=admin.members.find(m=>m.id===2);
 assert.deepEqual(member.instagram,['@first','second']);
 assert.equal(member.social_accounts,undefined);
 assert.deepEqual(admin.members.find(m=>m.id===3).instagram,[]);
 assert.deepEqual((await call(3,'state')).members,[]);
});

test('fresh attempts preserve rejected history and deletion is restricted to unapproved owners',async t=>{
 const {call,db,today}=await setup(t,{scan:true});
 const {taskKey}=await call(1,'engagementTask',{campaign:10,title:'Retry',portal:'Instagram',targetUrl:'https://www.instagram.com/p/retry/',startDate:today,endDate:today,submissionLimit:1,commentsPerId:1,members:[2]});
 const task=db.prepare('SELECT id FROM engagement_tasks WHERE member=2').get().id;
 await call(2,'saveProfile',{mobile:'',accounts:['Demo','Other'].map(username=>({platform:'Instagram',username}))});
 const upload={task,username:'Demo',screenshot:await screenshot('Demo')};
 const {proof}=await call(2,'submitEngagement',upload);
 const reject=submission=>call(1,'reviewEngagement',{submission,status:'Rejected',feedback:'Please correct the comment'});
 await reject(proof.id);
 assert.equal((await call(2,'state')).commentAccounts[0].usage[taskKey],undefined);
 await call(2,'editEngagement',{submission:proof.id,screenshot:upload.screenshot},409);
 await call(2,'submitEngagement',{task,username:'Other'},400);
 const again=await call(2,'submitEngagement',{task,username:'Other',screenshot:await screenshot('Other')});
 assert.notEqual(again.proof.id,proof.id);
 const history=(await call(2,'state')).engagementSubmissions;
 assert.equal(history.length,2);
 const original=history.find(item=>item.id===proof.id);
 assert.equal(original.feedback,'Please correct the comment');
 assert.equal(original.evidence_hash,proof.evidence_hash);
 assert.equal(original.status,'Rejected');
 await call(1,'reviewEngagement',{submission:proof.id,status:'Approved'},409);
 const target={submission:again.proof.id};
 await call(3,'deleteEngagement',target,404);
 await call(1,'reviewEngagement',{...target,status:'Approved',proofHash:proof.evidence_hash},409);
 await call(2,'deleteEngagement',{...target,proofHash:proof.evidence_hash},409);
 await call(1,'deleteEngagement',target,403);
 await call(2,'deleteEngagement',target);
 assert.equal((await call(2,'state')).engagementTasks[0].status,'Rejected');
 await call(2,'deleteEngagement',{submission:proof.id});
 assert.equal((await call(2,'state')).engagementTasks[0].status,'Assigned');
 const next=await call(2,'submitEngagement',upload);
 await call(1,'reviewEngagement',{submission:next.proof.id,status:'Approved'});
 await call(2,'deleteEngagement',{submission:next.proof.id},409);
 await reject(next.proof.id);
 db.prepare("UPDATE engagement_tasks SET expires_at='2020-01-01T00:00:00Z' WHERE id=?").run(task);
 await call(2,'submitEngagement',upload,409);
});

test('verification preserves uploaded hashes including emoji',async t=>{
 const {call,db,today}=await setup(t,{scan:true});
 await call(1,'engagementTask',{campaign:10,title:'Emoji test',portal:'Instagram',targetUrl:'https://www.instagram.com/p/emoji/',startDate:today,endDate:today,submissionLimit:3,commentsPerId:3,members:[2]});
 const task=db.prepare('SELECT id FROM engagement_tasks WHERE member=2').get().id;
 await call(2,'saveProfile',{mobile:'',accounts:[{platform:'Instagram',username:'Demo'}]});
 const face=x=>`<g transform="translate(${x},132)"><circle r="19" fill="#ffbe18"/><path d="M-9 -5h4M5 -5h4M-9 4Q0 17 9 4" stroke="#311900" stroke-width="4" fill="none"/></g>`;
 const {createHash}=await import('node:crypto');
 for(const dark of [false,true]){
  const text=dark?'Amazing':'Great';
  const comment=text+'</text>'+face(250)+face(296)+'<text x="330" y="145">'+(dark?'':'work!');
  const image=await screenshot('Demo',comment,dark,dark?'jpeg':'png');
  const {proof}=await call(2,'submitEngagement',{task,username:'Demo',screenshot:image});
  assert.equal(proof.comment_text,'Amazing');
  assert.equal(proof.evidence_hash,createHash('sha256').update(Buffer.from(image.split(',')[1],'base64')).digest('hex'));
 }
});

test('disabled scanner accepts proof for review and ignores forged verification',async t=>{
 const {call,db,today}=await setup(t);
 await call(1,'engagementTask',{campaign:10,title:'Scan',portal:'Instagram',targetUrl:'https://www.instagram.com/p/scan/',startDate:today,endDate:today,submissionLimit:1,commentsPerId:1,members:[2]});
 const task=db.prepare('SELECT id FROM engagement_tasks WHERE member=2').get().id;
 await call(2,'saveProfile',{mobile:'',accounts:[{platform:'Instagram',username:'Demo'}]});
 await call(2,'submitEngagement',{task,username:'Demo',screenshot:await screenshot('Demo'),ai_scan:'matched'});
 const saved=(await call(1,'state')).engagementSubmissions[0];
 assert.equal(saved.status,'Submitted');
 assert.equal(saved.ai_scan,'unavailable');
 await call(2,'editEngagement',{submission:saved.id,ai_scan:'matched'});
 assert.equal((await call(1,'state')).engagementSubmissions[0].ai_scan,'unavailable');
});

test('missing author is flagged for review without attributing another comment',async t=>{
 const {call,db,today}=await setup(t,{scan:true});
 await call(1,'engagementTask',{campaign:10,title:'Scan',portal:'Instagram',targetUrl:'https://www.instagram.com/p/scan/',startDate:today,endDate:today,submissionLimit:1,commentsPerId:1,members:[2]});
 const task=db.prepare('SELECT id FROM engagement_tasks WHERE member=2').get().id;
 const username='jaipalsingh_007',wrong='itsdhruvbhardwaj';
 await call(2,'saveProfile',{mobile:'',accounts:[username,wrong].map(username=>({platform:'Instagram',username}))});
 const image=await screenshot(username,'Amazing');
 const {proof}=await call(2,'submitEngagement',{task,username:wrong,screenshot:image,ai_scan:'matched'});
 assert.equal(proof.ai_scan,'not_found');
 const saved=(await call(1,'state')).engagementSubmissions[0];
 assert.equal(saved.status,'Submitted');
 assert.equal(saved.ai_scan,'not_found');
 assert.equal(saved.comment_text,null);
 assert.equal((await call(1,'finance?project=10')).earned,0);
});

test('a merged Instagram underscore triggers manual review without changing the selected account',async t=>{
 const {call,db,today}=await setup(t,{scan:true});
 await call(1,'engagementTask',{campaign:10,title:'Review',portal:'Instagram',targetUrl:'https://www.instagram.com/p/check/',startDate:today,endDate:today,submissionLimit:1,commentsPerId:1,members:[2]});
 const task=db.prepare('SELECT id FROM engagement_tasks WHERE member=2').get().id;
 const username='jaipalsingh__007';
 await call(2,'saveProfile',{mobile:'',accounts:[{platform:'Instagram',username}]});
 await call(2,'submitEngagement',{task,username,screenshot:await screenshot(username)});
 const saved=(await call(1,'state')).engagementSubmissions[0];
 assert.equal(saved.status,'Submitted');
 assert.equal(saved.username,username);
 assert.equal(saved.ai_scan,'uncertain');
 assert.equal((await call(1,'finance?project=10')).earned,0);
});

test('review responses reflect committed decisions and simultaneous approvals pay once',async t=>{
 const {db,api,call}=await setup(t);
 db.exec(`
  INSERT INTO tasks(id,campaign,member,title,portal,due) VALUES(1,10,2,'Link','Blog','2026-12-18');
  INSERT INTO submissions(id,task,link,canonical,summary) VALUES(1,1,'https://example.com','example.com','Test');
  INSERT INTO engagement_tasks(id,campaign,member,task_key,title,portal,target_url,due) VALUES(1,10,2,'example','Post','Instagram','https://instagram.com/p/test','2026-12-18');
  INSERT INTO engagement_submissions(id,task,format,evidence,evidence_hash) VALUES(1,1,'screenshot','photo','hash'),(2,1,'screenshot','photo2','hash2');
 `);
 const data={submission:1,status:'Approved',previousStatus:'Submitted'};
 await call(1,'review',{...data,previousLink:'https://example.com/old'},409);
 for(const action of ['review','reviewEngagement']){
  const both=await Promise.all([api(1,action,data),api(1,action,data)]);
  assert.deepEqual(both.map(r=>r.status).sort(),[200,409]);
  const result=await both.find(r=>r.ok).json();
  assert.deepEqual(result.review,{id:1,task:1,status:'Approved',feedback:'',taskStatus:action==='review'?'Approved':'Submitted'});
 }
 assert.equal(db.prepare('SELECT SUM(approved) AS n FROM salary_months WHERE member=2').get().n,2);
});

test('link-only post tasks accept a platform URL without screenshot and allow corrections',async t=>{
 const {db,today,call}=await setup(t);
 const draft={campaign:10,title:'Link proof',portal:'Instagram',targetUrl:'https://instagram.com/p/test/',
  startDate:today,endDate:today,submissionMode:'link_only',submissionLimit:1,commentsPerId:1,members:[2]};
 const {taskKey}=await call(1,'engagementTask',draft);
 const task=db.prepare('SELECT id FROM engagement_tasks WHERE task_key=?').get(taskKey).id;
 await call(2,'saveProfile',{mobile:'',accounts:[{platform:'Instagram',username:'demo'}]});
 const proof={task,username:'demo'};
 for(const link of ['', 'http://instagram.com/p/test/', 'https://example.com/test'])
  await call(2,'submitEngagement',{...proof,link},400);
 const link='https://instagram.com/p/test/c/123/';
 const {proof:saved}=await call(2,'submitEngagement',{...proof,link});
 assert.equal(saved.format,'link');
 assert.equal(saved.evidence,link);
 const submission=saved.id;
 await call(1,'editEngagementTask',{...draft,taskKey,submissionMode:'screenshot'},409);
 await call(1,'reviewEngagement',{submission,status:'Changes requested',feedback:'Update link'});
 const corrected='https://instagram.com/p/test/c/456/';
 await call(2,'editEngagement',{submission,link:corrected});
 assert.equal((await call(1,'state')).engagementSubmissions.find(s=>s.id===submission).evidence,corrected);
 await call(1,'reviewEngagement',{submission,status:'Approved'});
});

test('requested corrections remain available after task expiry and close after the grace period',async t=>{
 const {db,today,call}=await setup(t);
 await call(1,'urgentTask',{...timedTask,kind:'link',members:[2]});
 const {taskKey}=await call(1,'engagementTask',{campaign:10,title:'Reply',portal:'X / Twitter',
  targetUrl:'https://x.com/example/status/123',startDate:today,endDate:today,submissionMode:'link_only',submissionLimit:1,members:[2]});
 const linkTask=db.prepare('SELECT id FROM tasks WHERE member=2').get().id;
 const postTask=db.prepare('SELECT id FROM engagement_tasks WHERE task_key=?').get(taskKey).id;
 await call(2,'submit',{task:linkTask,link:'https://instagram.com/p/example1/'});
 const {proof}=await call(2,'submitEngagement',{task:postTask,link:'https://x.com/example/status/456'});
 const linkSubmission=db.prepare('SELECT id FROM submissions WHERE task=?').get(linkTask).id;
 const before=Date.now();
 await call(1,'review',{submission:linkSubmission,status:'Changes requested',feedback:'Correct link'});
 await call(1,'reviewEngagement',{submission:proof.id,status:'Changes requested',feedback:'Correct link'});
 for(const [table,id] of [['submissions',linkSubmission],['engagement_submissions',proof.id]]){
  const deadline=db.prepare('SELECT correction_until FROM '+table+' WHERE id=?').get(id).correction_until;
  assert.ok(deadline>=before+12*3600000&&deadline<=Date.now()+12*3600000);
 }
 db.exec("UPDATE tasks SET expires_at='2000-01-01T00:00:00Z'; UPDATE engagement_tasks SET expires_at='2000-01-01T00:00:00Z'");
 const state=await call(2,'state');
 assert.ok(state.tasks.some(row=>row.id===linkTask));
 assert.ok(state.engagementTasks.some(row=>row.id===postTask));
 await call(3,'editLink',{submission:linkSubmission,link:'https://instagram.com/p/example2/'},404);
 await call(2,'editLink',{submission:linkSubmission,link:'https://instagram.com/p/example2/'});
 await call(2,'editEngagement',{submission:proof.id,link:'https://x.com/example/status/789'});
 for(const [table,id] of [['submissions',linkSubmission],['engagement_submissions',proof.id]]){
  const row=db.prepare('SELECT status,correction_until FROM '+table+' WHERE id=?').get(id);
  assert.equal(row.status,'Submitted');
  assert.equal(row.correction_until,null);
 }
 await call(1,'review',{submission:linkSubmission,status:'Changes requested',feedback:'Correct again'});
 await call(1,'reviewEngagement',{submission:proof.id,status:'Changes requested',feedback:'Correct again'});
 db.exec('UPDATE submissions SET correction_until=1; UPDATE engagement_submissions SET correction_until=1');
 await call(2,'editLink',{submission:linkSubmission,link:'https://instagram.com/p/example3/'},409);
 await call(2,'editEngagement',{submission:proof.id,link:'https://x.com/example/status/999'},409);
});

test('X link-only proof works without a profile username and respects the member limit',async t=>{
 const {db,today,call}=await setup(t);
 const {taskKey}=await call(1,'engagementTask',{campaign:10,title:'Reply',portal:'X / Twitter',
  targetUrl:'https://x.com/example/status/123',startDate:today,endDate:today,submissionMode:'link_only',submissionLimit:1,members:[2]});
 const task=db.prepare('SELECT id FROM engagement_tasks WHERE task_key=?').get(taskKey).id;
 await call(2,'submitEngagement',{task,link:'https://youtube.com/watch?v=123'},400);
 const link='https://x.com/demo/status/456';
 const {proof}=await call(2,'submitEngagement',{task,link});
 assert.equal(proof.username,null);
 assert.equal(proof.evidence,link);
 await call(2,'submitEngagement',{task,link},409);
 await call(1,'reviewEngagement',{submission:proof.id,status:'Changes requested',feedback:'Correct the URL'});
 const corrected='https://twitter.com/demo/status/789';
 const result=await call(2,'editEngagement',{submission:proof.id,link:corrected});
 assert.equal(result.proof.evidence,corrected);
});

test('Finance filters member earnings at IST midnight and transactions by posting date',async t=>{
 const {db,call}=await setup(t);
 db.exec(`INSERT INTO tasks(id,campaign,member,portal,title,due) VALUES(1,10,2,'Medium','Blog','2025-05-03');
 INSERT INTO submissions(task,link,canonical,summary,status,created) VALUES
 (1,'a','a','','Approved','2025-05-01 18:29:59'),(1,'b','b','','Approved','2025-05-01 18:30:00');
 INSERT INTO engagement_tasks(id,campaign,member,task_key,portal,title,target_url,due)
 VALUES(40,10,2,'example','YouTube','Video','https://youtu.be/example','2025-05-03');
 INSERT INTO engagement_submissions(task,format,evidence,evidence_hash,status,created,awarded_paise) VALUES
 (40,'link','one','a','Approved','2025-05-02 18:29:59',300),
 (40,'link','two','b','Approved','2025-05-02 18:30:00',500);`);
 for(const postedOn of ['2025-05-01','2025-05-02'])await call(1,'recordTransaction',{campaign:10,entryId:randomUUID(),kind:'expense',note:'Design',amount:'10',postedOn});
 const daily=await call(1,'finance?project=10&day=2025-05-02');
 assert.deepEqual([daily.costs[0].links,daily.costs[0].proofs,daily.earned,daily.expenses,daily.remaining],[1,1,550,1000,-1550]);
 assert.equal(daily.entries.length,1);
 assert.equal((await call(1,'finance?project=10')).earned,1300);
 const allDay=await call(1,'finance?project=all&day=2025-05-02');
 assert.deepEqual([allDay.earned,allDay.expenses],[550,1000]);
 assert.equal((await call(1,'finance?project=10&day=2025-05-04')).costs.length,0);
 await call(1,'finance?project=10&day=2025-02-30',undefined,400);
});

test('post controls pause, resume and permanently stop all assignments while preserving reviews',async t=>{
 const {today,call}=await setup(t);
 const draft={campaign:10,title:'Reply',portal:'X / Twitter',targetUrl:'https://x.com/example/status/123',
  startDate:today,endDate:today,submissionMode:'link_only',submissionLimit:2,members:[2,3]};
 const {taskKey}=await call(1,'engagementTask',draft);
 const tasks=async member=>(await call(member,'state')).engagementTasks.filter(t=>t.task_key===taskKey);
 const [first]=await tasks(2),[second]=await tasks(3);
 const link='https://x.com/demo/status/555';
 const {proof}=await call(2,'submitEngagement',{task:first.id,link});
 const pause={campaign:10,taskKey,from:'Active',to:'Paused'};
 await call(2,'changeTaskState',pause,403);
 await call(1,'changeTaskState',pause);
 await call(1,'changeTaskState',pause,409);
 assert.equal((await tasks(2)).length,0);
 assert.equal((await tasks(3)).length,0);
 assert.deepEqual((await tasks(1)).map(t=>t.task_state),['Paused','Paused']);
 await call(3,'submitEngagement',{task:second.id,link},409);
 await call(2,'editEngagement',{submission:proof.id,link},409);
 await call(1,'changeTaskState',{...pause,from:'Paused',to:'Active'});
 assert.equal((await tasks(2))[0].id,first.id);
 await call(3,'submitEngagement',{task:second.id,link});
 await call(1,'changeTaskState',{...pause,to:'Stopped'});
 await call(1,'changeTaskState',{...pause,from:'Stopped',to:'Active'},400);
 await call(1,'editEngagementTask',{...draft,taskKey},409);
 await call(2,'submitEngagement',{task:first.id,link},409);
 await call(1,'reviewEngagement',{submission:proof.id,status:'Approved'});
 assert.equal((await call(2,'state')).engagementSubmissions.find(p=>p.id===proof.id).status,'Approved');
 assert.equal((await call(1,'finance?project=10')).earned,250);
});

test('admin profile counts individual required and completed submissions across 30 IST days',async t=>{
 const {db,today,call}=await setup(t);
 const start=new Date(Date.parse(today)-29*86400000).toISOString().slice(0,10);
 const boundary=new Date(Date.parse(start)-19800000).toISOString().slice(0,19).replace('T',' ');
 const old=new Date(Date.parse(start)-19801000).toISOString().slice(0,19).replace('T',' ');
 const stats=async()=> (await call(1,'profile?member=2')).taskStats;
 assert.deepEqual(await stats(),{assigned:0,completed:0});
 db.exec(`INSERT INTO engagement_tasks(id,campaign,member,task_key,portal,title,target_url,due,created,submission_limit,deleted)
 VALUES (1,10,2,'first','Instagram','Post','url','${today}','${boundary}',2,0),
 (2,10,2,'old','Instagram','Old','url','${today}','${old}',1,0),
 (3,10,3,'other','Instagram','Other','url','${today}','${boundary}',1,0),
 (4,10,2,'deleted','Instagram','Deleted','url','${today}','${boundary}',1,1);
 INSERT INTO engagement_submissions(task,format,evidence,evidence_hash,status) VALUES
 (1,'link','one','a','Approved'),(1,'link','two','b','Changes requested'),(1,'link','three','c','Rejected');
 INSERT INTO tasks(campaign,member,portal,title,due,assigned_on,status) VALUES
 (10,2,'Medium','Link','${today}','${today}','Submitted'),(10,2,'Medium','Monthly platform submission','${today}',NULL,'Approved');`);
 assert.deepEqual(await stats(),{assigned:3,completed:2});
 db.exec("UPDATE engagement_submissions SET status='Submitted' WHERE evidence_hash='b'");
 assert.deepEqual(await stats(),{assigned:3,completed:3});
 assert.equal((await call(2,'profile')).taskStats,undefined);
});

test('Instagram comment assignments are private, unique and bound to proof through reviews',async t=>{
 const {call}=await setup(t);
 const commentPlan=[{member:2,lines:['Hello ❤️','Second']},{member:3,lines:['Third','Fourth']}];
 const draft={...timedTask,usernamesPerMember:1,commentsPerId:2,commentPlan,instructions:'Read first'};
 await call(1,'engagementTask',{...draft,commentPlan:[commentPlan[0],{member:3,lines:['HELLO   ❤️','Other']}]},400);
 await call(1,'engagementTask',{...draft,commentPlan:commentPlan.slice(1)},400);
 const {taskKey}=await call(1,'engagementTask',draft);
 const rows=(await call(2,'state')).engagementTasks.filter(r=>r.task_key===taskKey);
 assert.equal(rows.length,1);
 assert.deepEqual(JSON.parse(rows[0].assigned_comments),commentPlan[0].lines);
 assert.equal(rows[0].instructions,'Read first');
 await call(2,'saveProfile',{mobile:'',accounts:[{platform:'Instagram',username:'alpha'}]});
 const send=async(assignedComment,text,status)=>call(2,'submitEngagement',{assignedComment,task:rows[0].id,username:'alpha',screenshot:await screenshot('alpha',text)},status);
 await send('Third','foreign',409);
 const upload=new FormData();
 upload.set('assignedComment','Second');
 upload.set('task',String(rows[0].id));
 upload.set('username','alpha');
 upload.set('screenshotFile',new Blob([Buffer.from((await screenshot('alpha','proof')).split(',')[1],'base64')],{type:'image/png'}),'proof.png');
 const {proof}=await call(2,'submitEngagement',upload);
 assert.equal(proof.assigned_comment,'Second');
 await send('Second','duplicate',409);
 await call(1,'reviewEngagement',{submission:proof.id,status:'Rejected',feedback:'retry'});
 const retry=await send('Second','retry',200);
 await call(1,'reviewEngagement',{submission:proof.id,status:'Approved'},409);
 await call(1,'reviewEngagement',{submission:retry.proof.id,status:'Approved'});
 const edit={...draft,taskKey,commentPlan:commentPlan.map(e=>({...e,original:e.lines}))};
 edit.commentPlan[0].lines=['New','Invalid'];
 await call(1,'editEngagementTask',edit,409);
 edit.commentPlan[0].lines=['New','Second'];
 await call(1,'editEngagementTask',edit);
 const updated=await call(2,'state');
 assert.equal(updated.engagementSubmissions.find(r=>r.id===retry.proof.id).status,'Approved');
 assert.deepEqual(JSON.parse(updated.engagementTasks.find(r=>r.id===rows[0].id).assigned_comments),['New','Second']);
});

test('assigned Instagram proof checks the slot before saving and cannot substitute text during edits',async t=>{
 const {call,db}=await setup(t,{scan:true});
 const username='unclear_name';
 await call(2,'saveProfile',{mobile:'',accounts:[{platform:'Instagram',username}]});
 const lines=['Amazing!','Completely different'];
 const {taskKey}=await call(1,'engagementTask',{...timedTask,members:[2],submissionLimit:2,commentsPerId:2,commentPlan:[{member:2,lines}]});
 const task=db.prepare('SELECT id FROM engagement_tasks WHERE task_key=?').get(taskKey).id;
 const data={task,username,screenshot:await screenshot(username)};
 await call(2,'submitEngagement',{...data,assignedComment:lines[1]},422);
 assert.equal((await call(2,'state')).engagementSubmissions.length,0);
 const {proof}=await call(2,'submitEngagement',{...data,assignedComment:lines[0]});
 assert.equal(proof.ai_scan,'comment_unverified');
 assert.equal(proof.status,'Submitted');
 const changed=await call(2,'editEngagement',{submission:proof.id,username,assignedComment:lines[1],screenshot:await screenshot(username,'new')});
 assert.equal(changed.proof.assigned_comment,lines[0]);
 assert.equal(changed.proof.ai_scan,'comment_unverified');
 assert.equal((await call(1,'finance?project=10')).earned,0);
});

test('voting locks IDs across members and pays only the validated review amount',async t=>{
 const {call,db,today}=await setup(t,{scan:true});
 for(const id of [2,3])await call(id,'saveProfile',{mobile:'',accounts:['Alpha','Beta'].map(username=>({platform:'Instagram',username}))});
 const draft={campaign:10,title:'Vote',taskType:'voting',targetUrl:'https://www.instagram.com/p/example/',startDate:today,endDate:today,members:[2,3]};
 const {taskKey}=await call(1,'engagementTask',draft);
 assert.match(taskKey,/^vote-/);
 const task=id=>db.prepare('SELECT id FROM engagement_tasks WHERE task_key=? AND member=?').get(taskKey,id).id;
 const upload={task:task(2),username:'Alpha',screenshot:await screenshot('Alpha')};
 const {proof}=await call(2,'submitEngagement',upload);
 const submission=proof.id;
 await call(2,'submitEngagement',upload,409);
 await call(2,'deleteEngagement',{submission},409);
 await call(2,'editEngagement',{submission,username:'Beta',screenshot:upload.screenshot},409);
 const review={submission,status:'Approved'};
 for(const approvalAmount of [undefined,0,1.5,16,-1,'1e1',[5]])await call(1,'reviewEngagement',{...review,approvalAmount},400);
 await call(1,'reviewEngagement',{submission,status:'Rejected',feedback:'Wrong post'});
 await call(3,'submitEngagement',{...upload,task:task(3)},409);
 await call(1,'reviewEngagement',{...review,approvalAmount:'15'});
 await call(1,'reviewEngagement',{...review,approvalAmount:'15'},409);
 const next=await call(2,'submitEngagement',{...upload,username:'Beta',screenshot:await screenshot('Beta')});
 await call(1,'reviewEngagement',{submission:next.proof.id,status:'Approved',approvalAmount:5});
 const total=()=>db.prepare('SELECT SUM(paise) AS n FROM salary_months WHERE member=2').get().n;
 assert.equal(total(),2000);
 await call(1,'reviewEngagement',{submission,status:'Changes requested',feedback:'Fix proof'});
 assert.equal(total(),500);
 await call(1,'editEngagementTask',{...draft,taskKey,taskType:'regular'},409);
});

test('voting scan only counts readable comments by the exact account',async()=>{
 const {matchComment}=await import('../src/pr/proof-scan.mjs');
 const one={author:'@Demo',text:'A',clear:true};
 const rows=[one,{...one,text:'B'},{...one,author:'demo_'},{...one,clear:false}];
 assert.equal(matchComment(rows,'demo','Instagram',null,true,[],true).status,'vote_count:2');
 assert.equal(matchComment(rows,'demo','Instagram').status,'uncertain');
});
