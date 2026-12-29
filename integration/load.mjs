import {studio} from '../test-support/studio.mjs';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {randomBytes,createHash} from 'node:crypto';
import sharp from 'sharp';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
const ids=Array.from({length:25},(_,i)=>i+2);
const images=[];
for(let i=0;i<10;i++) images.push(await sharp((process.argv.includes('--small')?Buffer.concat([randomBytes(1170*900*3),Buffer.alloc(1170*1632*3,235)]):randomBytes(1170*2532*3)),{raw:{width:1170,height:2532,channels:3}}).jpeg({quality:90}).toBuffer());
console.log('bytes per JPEG',images[0].length);
async function run(both,n){
 const pr=await studio({scan:true,loadTest:true});
 let c,monitor,lines;
 const times={},errors=[];
 console.log(both?'Shared':'Socials',n);
 async function call(app,id,path,data,label){
  const t=performance.now();
  const res=await app.api(id,path,data);
  if(!res.ok)throw Error(path+' '+res.status+' '+(await res.text()).slice(0,150));
  const obj=data?.excel?Buffer.from(await res.arrayBuffer()):await res.json();
  if(data?.excel)assert.equal(obj.toString('ascii',0,2),'PK');
  if(label==='upload') console.log('proof received'); if(label)(times[label]??=[]).push(Math.round(performance.now()-t));
  return obj;
 }
 function client(action,extra={},label){
  const sub=action==='list'?'client':'manager';
  const idToken='mock.'+Buffer.from(JSON.stringify({sub,aud:'mock',iss:'https://securetoken.google.com/mock',firebase:{sign_in_provider:'google.com'}})).toString('base64url')+'.mock';
  return call(c,2,sub==='client'?'client-report':'client-management',{idToken,action,handle:'fan',...extra},label);
 }
 async function sync(){
  const status=()=>c.db.prepare('SELECT * FROM page_sync').get();
  const last=status()?.checked;
  await client('instagramSync');
  for(let i=0;i<400;i++){
   await wait(50);
   if(status()?.checked!==last){assert.equal(status().status,'Synced');return}
  }
  throw Error('sync timeout');
 }
 try{
  const {db,today,cookies}=pr; console.log('seeding');
  for(const id of ids){
   if(id>3){
    db.prepare("INSERT INTO users(id,name,role,password,email) VALUES(?,?,'team','',?)").run(id,'User'+id,id+'@example.com');
    db.prepare('INSERT INTO project_members(campaign,member) VALUES(10,?)').run(id);
    const token=randomBytes(32).toString('hex');
    db.prepare('INSERT INTO oauth_sessions(token,"user",expires) VALUES(?,?,?)').run(createHash('sha256').update(token).digest('hex'),id,Date.now()+3600000);
    cookies[id]='pr_session_team='+token;
   }
   db.prepare('UPDATE users SET social_accounts=? WHERE id=?').run(JSON.stringify([{platform:'Instagram',username:'user'+id}]),id);
  }
  const tasks=[];
  for(let i=0;i<30+n;i++){
   const {taskKey}=await call(pr,1,'engagementTask',{campaign:10,title:'Test '+i,portal:'Instagram',targetUrl:'https://www.instagram.com/p/example'+i+'/',startDate:today,endDate:today,members:ids,commentsPerId:1,submissionLimit:1,taskPay:'2.50'});
   const rows=db.prepare('SELECT id,member FROM engagement_tasks WHERE task_key=? ORDER BY member').all(taskKey);
   assert.equal(rows.length,25);
   if(i<30)for(const row of rows)db.prepare("INSERT INTO engagement_submissions(task,format,evidence,evidence_hash,status) VALUES(?,'screenshot',?,?,'Approved')").run(row.id,'https://example.com/'+row.id,String(row.id));
   else tasks.push(rows);
  }
  if(both){
   c=await studio({clientAuth:true,loadTest:true});
   c.db.exec('PRAGMA busy_timeout=5000'); await client('grant',{email:'client@example.com'});
   await sync();
  }
  console.log('seeded'); monitor=spawn('python',['-u','integration/limits.py',String(pr.pid),...(c?[String(c.pid)]:[])],{windowsHide:true,stdio:['pipe','pipe','inherit']});
  lines=createInterface({input:monitor.stdout})[Symbol.asyncIterator]();
  assert.equal((await lines.next()).value,'ready');
  console.log('limited'); for(const rows of tasks){
   const work=rows.slice(0,10).map(async({id,member},i)=>{
    const form=new FormData();
    form.set('task',String(id));form.set('username','user'+member);
    form.set('screenshotFile',new Blob([images[i],Buffer.from(String(id))],{type:'image/jpeg'}),'proof.jpg');
    const {proof}=await call(pr,member,'submitEngagement',form,'upload');
    await call(pr,1,'reviewEngagement',{submission:proof.id,status:'Approved'},'review');
   });
   if(c)work.push(sync(),...Array.from({length:7},(_,i)=>client('list',{excel:i>=5},i>=5?'excel':'analytics')));
   work.push(...[1,...ids].map(id=>call(pr,id,'state',undefined,id===1?'admin':'team')));
   const results=await Promise.allSettled(work);
   for(const r of results)if(r.status==='rejected')errors.push(r.reason.message);
   if(errors.length)break;
  }
  if(errors.length)process.exitCode=1; console.log('errors',errors.length,[...new Set(errors)].slice(0,5));
  console.log(db.prepare("SELECT count(*) proofs,count(distinct task) uniqueTasks,sum(status='Approved') approved FROM engagement_submissions").get());
  if(c)console.log(c.db.prepare('SELECT count(*) readings FROM reel_readings').get());
 }finally{
  console.log('stopping monitor'); monitor?.stdin.end();
  if(lines)console.log((await lines.next()).value);
  for(const [label,v] of Object.entries(times))console.log(label,v.length,'p95 ms',v.sort((a,b)=>a-b)[Math.ceil(.95*v.length)-1]);
  await pr.close();await c?.close();
 }
}
for(const shared of (process.argv.includes('--shared')?[true]:[false,true]))await run(shared,Number(process.argv[2]||1));


