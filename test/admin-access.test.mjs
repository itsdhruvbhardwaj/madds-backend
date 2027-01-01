import {test} from 'node:test';
import assert from 'node:assert/strict';
import {studio} from '../test-support/studio.mjs';
test('owner grants, updates and revokes live Google sessions',async t=>{
 const {api,cookies,close,db,today}=await studio({adminAuth:true});
 t.after(close);
 const email='delegate@example.com';
 const idToken='mock.'+Buffer.from(JSON.stringify({sub:'delegate',aud:'mock',iss:'https://securetoken.google.com/mock',firebase:{sign_in_provider:'google.com'}})).toString('base64url')+'.mock';
 async function call(id,path,data,status=200){
  const res=await api(id,path,data);
  const obj=await res.json();
  assert.equal(res.status,status,path+' '+obj.error);
  if(path==='login'&&res.ok)cookies.delegate=res.headers.get('set-cookie').split(';')[0];
  return obj;
 }
 const login=status=>call('delegate','login',{role:'admin',idToken},status);
 const grant=(mode,tabs,status)=>call(1,'subAdmin',{mode,email,tabs},status);
 await login(403);
 await call(2,'admin-directory',undefined,403);
 await call(2,'subAdmin',{mode:'add',email,tabs:['Team']},403);
 await grant('add',[],400);
 await grant('add',['Sub-admins'],400);
 for(const address of ['admin@example.com','riya@example.com'])await call(1,'subAdmin',{email:address,mode:'add',tabs:['Team']},409);
 await grant('add',['Overview']);
 await login(200);
 const overview=await call('delegate','state');
 assert.equal(overview.user.owner,false);
 assert.deepEqual(overview.members,[]);
 assert.equal(overview.payroll,undefined);
 for(const path of ['admin-directory','finance','salary-sheet','salary-qr','notifications','team-mail','engagement-evidence','profile','member-report','project-report'])await call('delegate',path,undefined,403);
 await grant('edit',['Team']);
 await call('delegate','teamGroup',{name:'Test group',members:[2]});
 await call('delegate','review',{submission:1},403);
 const directory=await call(1,'admin-directory');
 assert.ok(directory.activity.some(a=>a.actor===email&&a.action==='teamGroup'));
 await grant('edit',directory.tabs);
 await call('delegate','admin-directory',undefined,403);
 await call('delegate','subAdmin',{mode:'revoke',email},403);
 await grant('edit',['Projects']);
 await call('delegate','engagementTask',{taskPay:'5'},403);
 await call('delegate','teamGroup',{},403);
 db.prepare('UPDATE campaigns SET pay_paise=538').run();
 assert.equal((await call('delegate','state')).campaigns[0].pay_paise,undefined);
 await grant('edit',['Tasks']);
 const task={startDate:today,endDate:today,campaign:10,title:'Example',portal:'Instagram',targetUrl:'https://www.instagram.com/p/example/',members:[2],submissionLimit:1,commentsPerId:1};
 const {taskKey}=await call('delegate','engagementTask',task);
 const workspace=await call('delegate','state');
 assert.deepEqual(workspace.campaigns.find(p=>p.id===10).roster.sort(),[2,3]);
 assert.equal(workspace.engagementTasks[0].target_url,task.targetUrl);
 assert.equal(workspace.engagementTasks[0].effective_pay_paise,undefined);
 await call('delegate','editEngagementTask',{...task,taskKey,title:'Changed'});
 await call('delegate','campaignStatus',{campaign:10,stop:1},403);
 await call('delegate','reviewEngagement',{},403);
 db.prepare('UPDATE admin_grants SET tabs=? WHERE email=?').run('["Assignments"]',email);
 assert.deepEqual((await call('delegate','state')).user.tabs,['Submissions']);
 await call('delegate','editEngagementTask',{...task,taskKey},403);
 await grant('revoke');
 await call('delegate','state',undefined,401);
 await login(403);
 await grant('add',['Submissions']);
 await call('delegate','state',undefined,401);
 await login(200);
 assert.deepEqual((await call('delegate','state')).user.tabs,['Submissions']);
});
test('only the designated owner can manage grants among full admins',async()=>{
 const {accessControl}=await import('../src/pr/admin-access.mjs');
 const admins=new Set(['owner@example.com','other@example.com']);
 const acl=accessControl({},admins,'owner@example.com');
 assert.equal(acl.isOwner({role:'admin',email:'owner@example.com'}),true);
 assert.equal(acl.isOwner({role:'admin',email:'other@example.com'}),false);
 assert.equal(acl.isOwner({role:'team',email:'owner@example.com'}),false);
 await assert.rejects(acl.save({},{role:'admin',email:'other@example.com'}),{status:403});
});
test('each tab has separate data permissions and denies unrelated actions',async()=>{
 const {tabs,restrictState,permitted}=await import('../src/pr/admin-access.mjs');
 for(const tab of tabs){
  const state=restrictState({members:[{instagram:['privatehandle']}],campaigns:[{id:1,pay_paise:500}],claims:[{bank:'privatebank'}],payroll:[{}],
   engagementTasks:[{id:1,pay_paise:500}],tasks:[],submissions:[],engagementSubmissions:[{id:1,comment_text:'privatecomment'}]},[tab]);
  assert.equal(JSON.stringify(state).includes('privatebank'),tab==='Salary');
  assert.equal(JSON.stringify(state).includes('privatehandle'),tab==='Social Accounts');
  assert.equal(JSON.stringify(state).includes('privatecomment'),tab==='Submissions');
  assert.throws(()=>permitted([tab],'subAdmin'),{status:403});
  assert.throws(()=>permitted([tab],'unknown-action'),{status:403});
  for(const [name,action] of Object.entries({Projects:'editProject',Tasks:'engagementTask',Submissions:'review',Team:'archiveMember',Notifications:'notifications',Email:'team-mail',Salary:'markSalaryPaid',Finance:'voidTransaction'})){
   if(tab===name)permitted([tab],action);
   else assert.throws(()=>permitted([tab],action),{status:403});
  }
 }
});
