import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

// Run the actual HTTP handlers with isolated SQLite data and no external requests.
export async function studio({initialSql,scan=false,clientAuth=false,loadTest=false,adminAuth=false}={}){
 const directory=mkdtempSync(join(tmpdir(),'madds-test-'));
 if(initialSql){
  const existing=new DatabaseSync(join(directory,'desk.sqlite'));
  try{existing.exec(initialSql);}finally{existing.close();}
 }
 const probe=createServer();
 probe.listen(0,'127.0.0.1');
 await once(probe,'listening');
 const {port}=probe.address();
 await new Promise(resolve=>probe.close(resolve));
 const origin='http://127.0.0.1:'+port;
 const script=`globalThis.fetch=async (url,{body})=>{
  if(process.env.IG_ACCOUNTS && String(url).startsWith('https://graph.instagram.com/')){
   await new Promise(resolve=>setTimeout(resolve,15));
   const path=new URL(url).pathname;
   if(path.endsWith('/me'))return Response.json({id:'123',username:'fan',followers_count:600});
   if(path.endsWith('/media'))return Response.json({data:Array.from({length:60},(_,i)=>({id:String(i+500),media_product_type:'REELS',permalink:'https://www.instagram.com/reel/test'+i+'/',timestamp:new Date().toISOString(),like_count:2,comments_count:1}))});
   return Response.json({data:['views','likes','comments'].map(name=>({name,total_value:{value:80}}))});
  }
  if(url==='https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=mock'){
   const {idToken}=JSON.parse(body);
   const {sub}=JSON.parse(Buffer.from(idToken.split('.')[1],'base64url'));
   return Response.json({users:[{localId:sub,email:sub+'@example.com',emailVerified:true,providerUserInfo:[{providerId:'google.com'}]}]});
  }
  if(url==='https://openrouter.ai/api/v1/chat/completions'&&process.env.OPENROUTER_API_KEY==='test'){
   const comments=['jaipalsingh_007','Demo','Other','first','second','busy','riya.office'].map(author=>({author,text:'Amazing',clear:true}));
   return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({comments,readable:true})}}]});
  }
  if(!url.startsWith('https://api.cloudinary.com/v1_1/mock/'))throw new Error('Unexpected external request');
  const id=body.get('public_id');
  return Response.json({public_id:id,secure_url:'https://example.com/'+id+'.webp',result:'ok'});
 };
 import('./src/${clientAuth?"client":"pr"}/server.mjs');`;
 const child=spawn(process.execPath,['-e',script],{
  cwd:fileURLToPath(new URL('../',import.meta.url)),windowsHide:true,stdio:['ignore','pipe','inherit'],
  env:{...(loadTest?{SystemRoot:process.env.SystemRoot,TEMP:directory,TMP:directory}:process.env),OPENROUTER_API_KEY:scan?'test':'',PORT:String(port),PR_ORIGIN:origin,RENDER:'false',PR_DATA_DIR:directory,DATABASE_URL:'',
   IG_ACCOUNTS:loadTest&&clientAuth?'[{"handle":"fan","token":"mock"}]':'',...(clientAuth||adminAuth?{CLIENT_ADMIN_EMAILS:'manager@example.com',FIREBASE_PROJECT_ID:'mock',FIREBASE_APP_ID:'mock',
   FIREBASE_AUTH_DOMAIN:'mock.firebaseapp.com',FIREBASE_API_KEY:'mock'}:{}),PR_ADMIN_EMAILS:'admin@example.com',CLOUDINARY_CLOUD_NAME:'mock',CLOUDINARY_API_KEY:'mock',CLOUDINARY_API_SECRET:'mock'}
 });
 let db;
 async function close(){
  db?.close();
  if(child.exitCode===null&&child.signalCode===null){
   const exited=once(child,'exit');
   child.kill();
   await exited;
  }
  rmSync(directory,{recursive:true,force:true,maxRetries:5});
 }
 try{
  await Promise.race([new Promise(resolve=>child.stdout.on('data',data=>{if(data.toString().includes('Database ready'))resolve()})),once(child,'exit').then(()=>{throw new Error('Test server exited');})]);
  db=new DatabaseSync(join(directory,'desk.sqlite'));
  if(!clientAuth)db.exec(`PRAGMA busy_timeout=5000;
   INSERT INTO users(id,name,role,password,email) VALUES
   (1,'Admin','admin','','admin@example.com'),(2,'Riya Gupta','team','','riya@example.com'),(3,'Dev','team','','dev@example.com');
   INSERT INTO campaigns(id,client,title,brief,task_based) VALUES
   (10,'','Summer campaign','Demo project',1),(20,'','Launch project','Demo project',1);
   INSERT INTO project_members(campaign,member) VALUES(10,2),(10,3),(20,2);
  `);
  const cookies={};
  if(!clientAuth)for(const id of [1,2,3]){
   const token=randomBytes(32).toString('hex');
   const role=id===1?'admin':'team';
   db.prepare('INSERT INTO oauth_sessions(token,"user",expires) VALUES(?,?,?)').run(createHash('sha256').update(token).digest('hex'),id,Date.now()+3600000);
   cookies[id]='pr_session_'+role+'='+token;
  }
  function api(id,path,data,active=false){
   const headers={'X-PR-Portal':id===1||id==='delegate'?'admin':'team',cookie:cookies[id],origin};
   if(active)headers['X-PR-Activity']='1';
   if(data instanceof FormData)return fetch(origin+'/api/'+path,{headers,method:'POST',body:data});
   headers['Content-Type']='application/json';
   return fetch(origin+'/api/'+path,{headers,method:data?'POST':'GET',body:JSON.stringify(data)});
  }
  const today=new Date(Date.now()+19800000).toISOString().slice(0,10);
  return {db,api,today,close,pid:child.pid,cookies};
 }catch(error){await close();throw error;}
}
