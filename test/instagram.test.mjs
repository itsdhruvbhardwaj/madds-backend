import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomBytes} from 'node:crypto';
import {clientReports,dayAt} from '../src/client/client.mjs';

test('Instagram OAuth binds admin and username, renews encrypted tokens and disconnects',async t=>{
 const db=new DatabaseSync(':memory:');
 t.after(()=>db.close());
 const adapter={exec:s=>db.exec(s),transaction:fn=>fn()};
 for(const method of ['get','run','all'])adapter[method]=(s,...args)=>db.prepare(s)[method](...args);
 const env={IG_APP_ID:'123',IG_APP_SECRET:'test-secret',IG_REDIRECT_URI:'https://client.example/admin',IG_REDIRECT_URIS:'https://client.maddsofficial.com/admin',IG_TOKEN_KEY:randomBytes(32).toString('base64')};
 let renewed=false,exchangedRedirect;
 const mock=async(url,opts)=>{
  const {pathname}=new URL(url);
  if(pathname==='/oauth/access_token'){
   assert.equal(opts.body.get('code'),'valid');
   exchangedRedirect=opts.body.get('redirect_uri');
   return Response.json({access_token:'short'});
  }
  if(pathname==='/access_token')return Response.json({access_token:'secret-value',expires_in:7*86400});
  if(pathname==='/refresh_access_token'){
   renewed=true;
   return Response.json({access_token:'renewed-token',expires_in:60*86400});
  }
  if(pathname.endsWith('/me'))return Response.json({username:'FanPage',id:'456',followers_count:30});
  if(pathname.endsWith('/insights')){
   assert.equal(opts.headers.Authorization,'Bearer renewed-token');
   return Response.json({data:['views','likes','comments'].map(name=>({name,total_value:{value:5}}))});
  }
  if(pathname.endsWith('/media'))return Response.json({data:[]});
  throw Error('Unexpected request');
 };
 const {admin,instagramAction,refresh}=await clientReports(adapter,[],mock,env);
 const email='admin@example.com';
 const start=handle=>instagramAction(email,{action:'instagramStart',handle});
 const finish=(state,actor=email)=>instagramAction(actor,{action:'instagramFinish',state,code:'valid'});
 await assert.rejects(finish((await start('wrong')).state),/does not match/);
 const {url,state}=await start('@fanpage');
 assert.equal(new URL(url).searchParams.get('redirect_uri'),env.IG_REDIRECT_URI);
 assert.ok(!url.includes(env.IG_APP_SECRET));
 await assert.rejects(finish(state,'other@example.com'),/expired/);
 await finish(state);
 assert.equal(exchangedRedirect,env.IG_REDIRECT_URI);
 await assert.rejects(finish(state),/already used/);
 await assert.rejects(instagramAction(email,{action:'instagramStart',handle:'fanpage',redirectUri:'https://unrelated.example/admin'}),/not configured/);
 const custom=await instagramAction(email,{action:'instagramStart',handle:'fanpage',redirectUri:env.IG_REDIRECT_URIS});
 assert.equal(new URL(custom.url).searchParams.get('redirect_uri'),env.IG_REDIRECT_URIS);
 await finish(custom.state);
 assert.equal(exchangedRedirect,env.IG_REDIRECT_URIS);
 await refresh();
 assert.ok(renewed);
 const result=await admin({action:'list'});
 assert.equal(result.rows.length,7);
 assert.equal(result.links[0].status,'Synced');
 assert.ok(!JSON.stringify(result).includes('renewed-token'));
 assert.ok(!adapter.get('SELECT secret FROM ig_library').secret.includes('renewed-token'));
 const migrated=await clientReports(adapter,[],mock,env);
 await migrated.refresh();
 assert.equal((await migrated.admin({action:'list'})).links[0].status,'Synced');
 await admin({action:'removeGlobal',handle:'fanpage'});
 assert.equal((await admin({action:'list'})).links.length,0);
 await assert.rejects(instagramAction(email,{action:'instagramSync',handle:'fanpage'}),/Connect/);
});
test('Unified Login selects only the requested asset and syncs via Facebook Graph',async t=>{
 const db=new DatabaseSync(':memory:');
 t.after(()=>db.close());
 const adapter={exec:s=>db.exec(s),transaction:fn=>fn()};
 for(const method of ['get','run','all'])adapter[method]=(s,...args)=>db.prepare(s)[method](...args);
 const env={IG_APP_ID:'123',IG_CONFIG_ID:'987',IG_APP_SECRET:'secret',IG_REDIRECT_URI:'https://client.example/admin',IG_TOKEN_KEY:randomBytes(32).toString('base64')};
 const mock=async(url,opts)=>{
  const {hostname,pathname,searchParams}=new URL(url);
  assert.equal(hostname,'graph.facebook.com');
  if(pathname.endsWith('/oauth/access_token')){
   assert.equal(opts.body.get('client_secret'),'secret');
   return Response.json({access_token:'private-value'});
  }
  assert.equal(opts.headers.Authorization,'Bearer private-value');
  if(pathname.endsWith('/assigned_instagram_accounts'))return Response.json(searchParams.has('after')?
   {data:[{id:'456',username:'FanPage'}]}:{data:[{id:'123',username:'other'}],paging:{next:'next',cursors:{after:'abc'}}});
  if(pathname.endsWith('/456'))return Response.json({id:'456',username:'FanPage',followers_count:30});
  if(pathname.endsWith('/456/insights'))return Response.json({data:['views','likes','comments'].map(name=>({name,total_value:{value:5}}))});
  if(pathname.endsWith('/456/media'))return Response.json({data:[]});
  throw Error('Unexpected request');
 };
 const {admin,instagramAction,refresh}=await clientReports(adapter,[],mock,env);
 async function connect(handle){
  const call=data=>instagramAction('admin@example.com',data);
  const {url,state}=await call({action:'instagramStart',handle});
  assert.equal(new URL(url).searchParams.get('config_id'),'987');
  assert.equal(new URL(url).hostname,'www.facebook.com');
  return call({action:'instagramFinish',state,code:'valid'});
 }
 await assert.rejects(connect('wrong'),/did not share/);
 await connect('fanpage');
 await refresh();
 const result=await admin({action:'list'});
 assert.equal(result.links.length,1);
 assert.equal(result.links[0].status,'Synced');
 assert.equal(result.rows.length,7);
 assert.ok(!JSON.stringify(result).includes('private-value'));
 assert.ok(!adapter.get('SELECT secret FROM ig_library').secret.includes('private-value'));
});
test('partial insights keep snapshots, missing metrics, actual zeros and earlier readings distinct',async t=>{
 const db=new DatabaseSync(':memory:');
 t.after(()=>db.close());
 const adapter={exec:s=>db.exec(s),transaction:fn=>fn()};
 for(const method of ['get','run','all'])adapter[method]=(s,...args)=>db.prepare(s)[method](...args);
 db.exec(`CREATE TABLE client_projects(id INTEGER PRIMARY KEY,title TEXT,client TEXT,description TEXT,start_date TEXT,end_date TEXT);
 INSERT INTO client_projects VALUES(1,'Old','Client','','2000-01-01','2000-01-02');
 CREATE TABLE report_daily(campaign INTEGER,handle TEXT,day TEXT,followers BIGINT,views BIGINT NOT NULL,likes BIGINT NOT NULL,comments BIGINT NOT NULL,source TEXT,updated TEXT,PRIMARY KEY(campaign,handle,day));
 INSERT INTO report_daily VALUES(1,'old','2000-01-01',1,2,3,4,'Manual','old');`);
 let mode='blocked';
 const mock=async url=>{
  const {pathname,searchParams}=new URL(url);
  if(pathname.endsWith('/me'))return Response.json({id:'456',username:'fan',followers_count:50});
  if(pathname.endsWith('/media'))return Response.json({data:[]});
  const metric=searchParams.get('metric');
  if(mode==='blocked'||metric.includes(','))return Response.json({error:{code:mode==='blocked'?10:100,message:'private'}},{status:400});
  return Response.json({data:metric==='likes'?[]:[{name:metric,total_value:{value:metric==='views'?14:0}}]});
 };
 const accounts=[{handle:'fan',token:'secret'}];
 const {admin,refresh}=await clientReports(adapter,accounts,mock);

 assert.equal(adapter.get("SELECT views FROM page_daily WHERE handle='old'").views,2);
 const current=()=>adapter.get("SELECT * FROM page_daily WHERE handle='fan' ORDER BY day DESC LIMIT 1");
 await refresh();
 assert.equal(current().followers,50);
 assert.equal(current().views,null);
 const status=(await admin({action:'list'})).links[0].status;
 assert.match(status,/Meta error 10/);
 assert.ok(!status.includes('private'));
 mode='split';
 await refresh();
 assert.equal(current().views,14);
 assert.equal(current().comments,0);
 assert.equal(current().likes,null);
 mode='blocked';
 await refresh();
 assert.equal(current().views,14);
});
