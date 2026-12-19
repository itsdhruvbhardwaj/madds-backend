import {createCipheriv,createDecipheriv,createHash,randomBytes} from 'node:crypto';

const day=86400000;
function fail(message,status=400){throw Object.assign(Error(message),{status})}

export async function instagram(db,fetcher=fetch,env=process.env,migrate=true){
 const {get,run,exec,transaction}=db;
 const {IG_APP_ID:client_id,IG_APP_SECRET:client_secret,IG_REDIRECT_URI:defaultRedirect}=env;
 const validRedirect=value=>{
  try{
   const url=new URL(value);
   return url.protocol==='https:'&&!url.username&&!url.password&&!url.search&&!url.hash&&url.pathname==='/admin'&&value===url.href;
  }catch{return false}
 };
 const redirects=[...new Set([defaultRedirect,...(env.IG_REDIRECT_URIS||'').split(',').map(value=>value.trim())].filter(validRedirect))];
 const fingerprint=uri=>createHash('sha256').update(uri).digest('hex');
 const key=Buffer.from(env.IG_TOKEN_KEY||'','base64');
 const config=env.IG_CONFIG_ID;
 const graph='https://graph.facebook.com/'+(env.IG_VERSION||'v24.0');
 const ready=(!config||/^\d+$/.test(config))&&!!(client_id&&client_secret&&key.length===32&&redirects.includes(defaultRedirect));
 if(migrate){
 await exec(`
 CREATE TABLE IF NOT EXISTS ig_pending(
 state TEXT PRIMARY KEY, campaign INTEGER REFERENCES client_projects(id) ON DELETE CASCADE,
 email TEXT NOT NULL, handle TEXT NOT NULL, expires BIGINT NOT NULL);
 CREATE TABLE IF NOT EXISTS ig_connections(
 campaign INTEGER REFERENCES client_projects(id) ON DELETE CASCADE,handle TEXT NOT NULL,
 account_id TEXT NOT NULL,secret TEXT NOT NULL,expires BIGINT NOT NULL,PRIMARY KEY(campaign,handle));
 CREATE TABLE IF NOT EXISTS ig_library(
 handle TEXT PRIMARY KEY,account_id TEXT,secret TEXT,expires BIGINT,aad_campaign INTEGER);
 CREATE TABLE IF NOT EXISTS ig_assignments(
 campaign INTEGER REFERENCES client_projects(id) ON DELETE CASCADE,
 handle TEXT REFERENCES ig_library(handle),PRIMARY KEY(campaign,handle));`);
 // Keep the original encryption context when moving existing tokens into shared storage.
 for(const row of await db.all('SELECT * FROM ig_connections ORDER BY expires DESC,campaign')){
  await run('INSERT INTO ig_library VALUES(?,?,?,?,?) ON CONFLICT(handle) DO NOTHING',
   row.handle,row.account_id,row.secret,row.expires,row.campaign);
  const saved=await get('SELECT account_id FROM ig_library WHERE handle=?',row.handle);
  if(saved.account_id!==row.account_id)continue; // Preserve conflicting legacy identities separately.
  await run('INSERT INTO ig_assignments VALUES(?,?) ON CONFLICT DO NOTHING',row.campaign,row.handle);
  await run('DELETE FROM ig_connections WHERE campaign=? AND handle=?',row.campaign,row.handle);
 }


 }
 function encrypt(token,aad){
  const iv=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',key,iv);
  cipher.setAAD(Buffer.from(aad));
  const data=Buffer.concat([cipher.update(token,'utf8'),cipher.final()]);
  return Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64');
 }
 function decrypt(secret,aad){
  const data=Buffer.from(secret,'base64');
  const cipher=createDecipheriv('aes-256-gcm',key,data.subarray(0,12));
  cipher.setAAD(Buffer.from(aad));
  cipher.setAuthTag(data.subarray(12,28));
  return Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString();
 }
 async function request(url,options={}){
  try{
   const res=await fetcher(url,{...options,redirect:'error',signal:AbortSignal.timeout(9000)});
   if(res.ok)return await res.json();
  }catch{}
  fail('Instagram authorization failed. Check the app settings and account permissions, then reconnect.',502);
 }
 function lifetime(response){
  if(!response.access_token||!(response.expires_in>0))fail('Instagram did not return a renewable token.',502);
  return Date.now()+Number(response.expires_in)*1000;
 }
 async function authorize(email,{action,handle,state,code,redirectUri}){
  if(!ready)fail('Instagram setup is incomplete. Configure the Instagram app credentials, redirect URI and token key on the backend.',503);
  if(action==='instagramStart'){
   handle=String(handle||'').trim().replace(/^@/,'').toLowerCase();
   if(!/^[a-z0-9._]{1,30}$/.test(handle))fail('Enter the Instagram username to connect.');
   const redirect_uri=redirectUri??defaultRedirect;
   if(!redirects.includes(redirect_uri))fail('Instagram is not configured for this Client hostname.');
   // Bind the chosen callback to the random, single-use state stored in the database.
   state=randomBytes(32).toString('hex')+'.'+fingerprint(redirect_uri);
   await transaction(async()=>{
    await run('DELETE FROM ig_pending WHERE expires<=? OR (campaign IS NULL AND handle=?)',Date.now(),handle);
    await run('INSERT INTO ig_pending VALUES(?,?,?,?,?)',state,null,email,handle,Date.now()+600000);
   });
   if(config){
    const params=new URLSearchParams({client_id,redirect_uri,state,response_type:'code',config_id:config});
    return {url:'https://www.facebook.com/dialog/oauth?'+params,state};
   }
   const params=new URLSearchParams({client_id,redirect_uri,state,response_type:'code',force_authentication:'1',
    scope:'instagram_business_basic,instagram_business_manage_insights'});
   return {url:'https://www.instagram.com/oauth/authorize?'+params,state};
  }
  if(action!=='instagramFinish'||typeof code!=='string'||!code||code.length>5000||typeof state!=='string')fail('Invalid Instagram callback.');
  // The original state format remains valid for authorizations already in flight.
  const [nonce,digest]=state.split('.');
  if(!/^[a-f0-9]{64}$/.test(nonce)||state.split('.').length>2)fail('Invalid Instagram callback.');
  const redirect_uri=digest?redirects.find(uri=>fingerprint(uri)===digest):state===nonce?defaultRedirect:null;
  if(!redirect_uri)fail('Instagram authorization callback is invalid. Connect again.');
  const pending=await transaction(()=>get('DELETE FROM ig_pending WHERE state=? AND campaign IS NULL AND email=? AND expires>? RETURNING handle',state,email,Date.now()));
  if(!pending)fail('Instagram authorization expired or already used. Connect again.');
  handle=pending.handle;
  if(config){
   const body=new URLSearchParams({client_id,client_secret,redirect_uri,code});
   const result=await request(graph+'/oauth/access_token',{method:'POST',body});
   if(!result.access_token)fail('Meta did not issue an access token.',502);
   const headers={Authorization:'Bearer '+result.access_token};
   // Follow cursors only on the fixed Graph host. Never persist a different shared asset.
   const params=new URLSearchParams({fields:'id,username',limit:'100'});
   for(let page=0;page<10;page++){
    const {data,paging}=await request(graph+'/me/assigned_instagram_accounts?'+params,{headers});
    const me=data?.find(a=>a.username?.toLowerCase()===handle);
    if(me){
     const expires=result.expires_in?lifetime(result):Number.MAX_SAFE_INTEGER;
     return saveConnection(handle,me,result.access_token,expires,true);
    }
    if(!paging?.next||!paging.cursors?.after)break;
    params.set('after',paging.cursors.after);
   }
   fail('Meta did not share @'+handle+'. Check the username and select that Instagram account during login.');
  }
  const body=new FormData();
  for(const [name,value] of Object.entries({client_id,client_secret,redirect_uri,code,grant_type:'authorization_code'}))body.set(name,value);
  const short=await request('https://api.instagram.com/oauth/access_token',{method:'POST',body});
  if(!short.access_token)fail('Instagram did not issue an access token.',502);
  const long=await request('https://graph.instagram.com/access_token?'+new URLSearchParams({
   grant_type:'ig_exchange_token',client_secret,access_token:short.access_token}));
  const expires=lifetime(long);
  const me=await request('https://graph.instagram.com/'+(env.IG_VERSION||'v24.0')+'/me?fields=id,username',{
   headers:{Authorization:'Bearer '+long.access_token}});
  return saveConnection(handle,me,long.access_token,expires,false);
 }
 async function saveConnection(handle,me,token,expires,unified){
  if(me.username?.toLowerCase()!==handle||!/^\d+$/.test(me.id))fail('The authorized Instagram account does not match @'+handle+'.');
  const prefix=unified?'meta:':'';
  const secret=prefix+encrypt(token,prefix+'null:'+handle+':'+me.id);
  await transaction(async()=>{
   const previous=await get('SELECT account_id FROM ig_library WHERE handle=?',handle);
   if(previous?.account_id&&previous.account_id!==String(me.id))fail('This handle belongs to a different connected account.');
   await run(`INSERT INTO ig_library VALUES(?,?,?,?,?) ON CONFLICT(handle)
    DO UPDATE SET account_id=excluded.account_id,secret=excluded.secret,expires=excluded.expires,aad_campaign=excluded.aad_campaign`,
    handle,String(me.id),secret,expires,null);
  });
  return {handle};
 }
 async function credentials(handle){
  const row=await get('SELECT * FROM ig_library WHERE handle=?',handle);
  if(!row||Number(row.expires)<=Date.now())fail('Reconnect Instagram.');
  const unified=row.secret.startsWith('meta:');
  const prefix=unified?'meta:':'';
  const aad=prefix+row.aad_campaign+':'+handle+':'+row.account_id;
  let token=decrypt(row.secret.slice(prefix.length),aad);
  if(!unified&&Number(row.expires)<Date.now()+10*day){
   const next=await request('https://graph.instagram.com/refresh_access_token?'+new URLSearchParams({grant_type:'ig_refresh_token',access_token:token}));
   const expires=lifetime(next);
   token=next.access_token;
   await run('UPDATE ig_library SET secret=?,expires=? WHERE handle=? AND secret=?',encrypt(token,aad),expires,handle,row.secret);
  }
  return {handle,token,unified,accountId:row.account_id};
 }
 return {ready,authorize,credentials};
}
