import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';

async function address(){
 const probe=createServer().listen(0,'127.0.0.1');
 await once(probe,'listening');
 const port=probe.address().port;
 await new Promise(resolve=>probe.close(resolve));
 return 'http://127.0.0.1:'+port;
}
test('separate API failures leave the other portal operational',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'madds-isolation-'));
 const running=new Set();
 async function stop(child){
  if(child.exitCode===null&&child.signalCode===null){
   const done=once(child,'exit');
   child.kill();
   await done;
  }
  running.delete(child);
 }
 t.after(async()=>{
  await Promise.all([...running].map(stop));
  rmSync(dir,{recursive:true,force:true,maxRetries:5});
 });
 const pr=await address(),client=await address(),p=await address(),c=await address();
 async function launch(script,url,backend,mode={}){
  const child=spawn(process.execPath,backend?[script]:['--import','./integration/firebase-stub.mjs',script],{cwd:new URL('../',import.meta.url),windowsHide:true,
   stdio:['ignore','ignore','inherit'],env:{SystemRoot:process.env.SystemRoot,PORT:new URL(url).port,
    PR_ORIGIN:p,PR_ADMIN_EMAILS:'test@example.com',PR_DATA_DIR:dir,BACKEND_URL:backend||'',FIREBASE_PROJECT_ID:'mock',FIREBASE_APP_ID:'mock',
    ...mode,FIREBASE_API_KEY:'mock',FIREBASE_AUTH_DOMAIN:'mock.firebaseapp.com'}});
  running.add(child);
  for(let n=0;n<150;n++){
   if(child.exitCode!==null)throw Error(script+' exited');
   try{if((await fetch(url+'/health')).ok)return child;}catch{}
   await wait(100);
  }
  throw Error(script+' startup timeout');
 }
 const post=(url,origin=p)=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-PR-Portal':'admin',origin},body:'{"role":"admin"}'});
 const prApi=await launch('src/pr/server.mjs',pr);
 const clientApi=await launch('src/client/server.mjs',client);
 await launch('../madds-pr/server.mjs',p,pr);
 await launch('../madds-client/server.mjs',c,client);
 assert.equal((await post(p+'/api/login','https://unrelated.invalid')).status,403);
 assert.equal((await post(p+'/api/login')).status,400);
 assert.equal((await post(c+'/api/client-report')).status,400);
 const claims={sub:'test',aud:'mock',iss:'https://securetoken.google.com/mock',firebase:{sign_in_provider:'google.com'}};
 const idToken='mock.'+Buffer.from(JSON.stringify(claims)).toString('base64url')+'.mock';
 const login=await fetch(p+'/api/login',{method:'POST',headers:{'Content-Type':'application/json','X-PR-Portal':'admin',origin:p},body:JSON.stringify({role:'admin',idToken})});
 assert.equal(login.status,200);
 const cookie=login.headers.get('set-cookie').split(';')[0];
 const state=()=>fetch(p+'/api/state',{headers:{cookie,'X-PR-Portal':'admin'}});
 const reports=()=>fetch(c+'/api/client-management',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({idToken,action:'list'})});
 assert.equal((await state()).status,200);
 assert.equal((await reports()).status,200);
 await stop(prApi);
 assert.equal((await reports()).status,200);
 assert.equal((await fetch(p+'/admin')).status,200);
 assert.equal((await post(p+'/api/login')).status,502);
 assert.equal((await post(c+'/api/client-report')).status,400);
 assert.equal((await fetch(client+'/health')).status,200);
 const restarted=await launch('src/pr/server.mjs',pr);
 await stop(clientApi);
 assert.equal((await state()).status,200);
 assert.equal((await post(c+'/api/client-report')).status,502);
 assert.equal((await fetch(p+'/health')).status,200);
 assert.equal((await post(p+'/api/login')).status,400);
 await stop(restarted);
 for(const [service,address,path] of [['pr',pr,'login'],['client',client,'client-management']]){
  const probe=await launch('src/'+service+'/server.mjs',address,null,{READ_ONLY_MODE:'true',RUN_MIGRATIONS:'true',RUN_PROOF_JOBS:'true',RUN_INSTAGRAM_SYNC:'true'});
  assert.deepEqual(await (await fetch(address+'/health')).json(),{ok:true,service,readOnly:true});
  assert.equal((await post(address+'/api/'+path)).status,503);
  assert.equal((await fetch(address+'/api/state')).status,503);
  await stop(probe);
 }
});
