import {fail,emailField} from '../shared/http.mjs';

export const accessSchema=`
 CREATE TABLE IF NOT EXISTS admin_grants(email TEXT PRIMARY KEY,tabs TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS admin_activity(id TEXT PRIMARY KEY,actor TEXT NOT NULL,action TEXT NOT NULL,target TEXT NOT NULL,created TEXT NOT NULL);
`;
const routes={
 Projects:['campaigns','campaignStatus','editProject','deleteProject','monthlyTarget','project-report'],
 Tasks:['engagementTask','editEngagementTask','changeTaskState','deleteEngagementTask','urgentTask','tasks'],
 Submissions:['review','reviewEngagement','engagement-evidence','member-report'],
 Team:['members','memberAccess','deleteMember','restoreMember','archiveMember','teamGroup','deleteTeamGroup','profile'],
 Notifications:['notifications'],Email:['team-mail'],
 Salary:['archivedClaim','salaryReminder','markSalaryPaid','salary-sheet','salary-report','salary-qr'],
 Finance:['finance','recordTransaction','voidTransaction']
};
export const tabs=['Overview','Projects','Tasks','Submissions','Member progress','Urgent tasks','Team','Social Accounts','Notifications','Email','Salary','Finance'];
// Keep saved review grants valid after the navigation rename.
const readTabs=value=>JSON.parse(value).map(name=>name==='Assignments'?'Submissions':name);
export function permitted(grant,action){
 if(!grant)return;
 if(!['revision','state','logout'].includes(action)&&!grant.some(tab=>routes[tab]?.includes(action)))fail('Access to this action is restricted.',403);
 if(['member-report','deleteProject'].includes(action)&&!grant.includes('Finance'))fail('Finance access required.',403);
}
export function accessControl(db,admins,owner){
 const isOwner=user=>user.role==='admin'&&admins.has(user.email)&&user.email===owner;
 async function access(user){
  if(user.role!=='admin'||admins.has(user.email))return null;
  const row=await db.get('SELECT tabs FROM admin_grants WHERE email=?',user.email);
  if(!row)fail('Admin access revoked.',401);
  return readTabs(row.tabs);
 }
 async function save(data,user){
  if(!isOwner(user))fail('Owner access required.',403);
  const email=emailField(data.email);
  if(admins.has(email))fail('This address already has full admin access.',409);
  const existing=await db.get('SELECT role FROM users WHERE email=?',email);
  if(existing&&existing.role!=='admin')fail('This address belongs to a team member. Use a separate Google account.',409);
  const grant=await db.get('SELECT tabs FROM admin_grants WHERE email=?',email);
  if(data.mode==='revoke'){
   if(!grant)fail('Access already revoked.',409);
   await db.run('DELETE FROM admin_grants WHERE email=?',email);
   await db.run('DELETE FROM oauth_sessions WHERE "user" IN (SELECT id FROM users WHERE email=? AND role=?)',email,'admin');
  }else{
   if(!['add','edit'].includes(data.mode)||Boolean(grant)!==(data.mode==='edit'))fail('Access has changed. Refresh the list.',409);
   if(!Array.isArray(data.tabs)||!data.tabs.length||data.tabs.some(t=>!tabs.includes(t)))fail('Choose at least one valid tab.');
   const selected=tabs.filter(t=>data.tabs.includes(t));
   await db.run('INSERT INTO admin_grants(email,tabs) VALUES(?,?) ON CONFLICT(email) DO UPDATE SET tabs=excluded.tabs',email,JSON.stringify(selected));
  }
 }
 async function audit(user,action,data){
  if(user.role!=='admin')return;
  const target=action==='subAdmin'?emailField(data.email)+' · '+data.mode+(data.mode==='revoke'?'':' · '+data.tabs.join(', ')):
   String(data.submission??data.taskKey??data.campaign??data.member??data.project??'').slice(0,100);
  await db.run('INSERT INTO admin_activity(id,actor,action,target,created) VALUES(?,?,?,?,?)',crypto.randomUUID(),user.email,action,target,new Date().toISOString());
 }
 async function directory(){
  return {tabs,admins:(await db.all('SELECT email,tabs FROM admin_grants ORDER BY email')).map(r=>({...r,tabs:readTabs(r.tabs)})),
   activity:await db.all('SELECT actor,action,target,created FROM admin_activity ORDER BY created DESC LIMIT 30')};
 }
 return {isOwner,access,save,audit,directory};
}

function select(rows,fields){
 return rows.map(row=>Object.fromEntries(fields.split(' ').map(key=>[key,row[key]])));
}
export function restrictState(s,grant){
 if(!grant)return s;
 const has=(...names)=>names.some(n=>grant.includes(n));
 const projects=has('Projects'),tasks=has('Tasks'),review=has('Submissions'),progress=has('Member progress');
 if(!has('Salary')){s.claims=[];delete s.payroll;delete s.salaryBanks;delete s.closedThrough;}
 if(!projects){s.availability=[];s.bookings=[];}
 if(!has('Team','Social Accounts','Projects','Tasks','Submissions','Member progress','Email','Notifications','Salary','Finance'))s.members=[];
 if(!has('Social Accounts')){
  // The assignment capacity estimator needs shared identity counts, never raw handles.
  const keys=new Map();
  for(const m of s.members)m.instagram=tasks?m.instagram.map(h=>{
   const key=h.normalize('NFKC').trim().replace(/^@+/,'').toLowerCase();
   if(!keys.has(key))keys.set(key,'account'+keys.size);
   return keys.get(key);
  }):[];
 }
 if(!has('Team','Social Accounts','Projects','Tasks','Submissions','Member progress','Email','Notifications'))s.teamGroups=[];
 if(!has('Finance'))for(const row of [...s.campaigns,...s.engagementTasks]){
  delete row.pay_paise;delete row.effective_pay_paise;
 }
 if(!projects){
  if(!has('Overview','Tasks','Submissions','Member progress','Notifications','Finance','Salary','Email'))s.campaigns=[];
  s.campaigns=select(s.campaigns,'id title start_date end_date stopped taskBased'+(has('Tasks','Notifications','Member progress','Email')?' roster':'')+(tasks&&has('Finance')?' pay_paise':''));
 }
 for(const key of ['tasks','engagementTasks']){
  if(!projects&&!tasks&&!review&&!progress){
   s[key]=s[key].flatMap(t=>{
    if(has('Urgent tasks')&&t.urgent_deadline)return [select([t],'id urgent_deadline campaignTitle name title portal status due expires_at')[0]];
    if(has('Notifications'))return [select([t],'id campaign member title task_key task_state portal start_date end_date due expires_at urgent_deadline status')[0]];
    return has('Overview')&&key==='tasks'?[{status:t.status}]:[];
   });
  }else if(!projects&&!tasks&&!review)s[key]=select(s[key],'id campaign member task_key status task_state start_date end_date due expires_at urgent_deadline submission_limit member_archived_at correction_until');
 }
 if(!review)for(const key of ['submissions','engagementSubmissions']){
  s[key]=projects||tasks||progress?select(s[key],'id task member campaign status portal task_key correction_until task_deleted created'+(key==='engagementSubmissions'&&(projects||tasks)?' assigned_comment':'')):
   has('Overview')?select(s[key],'campaign status'):[];
 }
 return s;
}
