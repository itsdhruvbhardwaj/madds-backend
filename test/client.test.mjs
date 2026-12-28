import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {studio} from '../test-support/studio.mjs';
import {clientReports,workbook,dayAt} from '../src/client/client.mjs';
import {reelGains,selectReels} from '../src/client/reel-gains.mjs';
import ExcelJS from 'exceljs';

test('verified client admin manages reports without membership in the Socials admin list',async t=>{
 const {api,close,db,today}=await studio({clientAuth:true});

 t.after(close);
 function request(sub,action,data={},path='client-management'){
  const claims={sub,aud:'mock',iss:'https://securetoken.google.com/mock',firebase:{sign_in_provider:'google.com'}};
  const idToken='mock.'+Buffer.from(JSON.stringify(claims)).toString('base64url')+'.mock';
  return api(2,path,{idToken,action,...data});
 }
 for(const sub of ['admin','client','riya'])assert.equal((await request(sub,'list')).status,403);
 assert.deepEqual((await (await request('manager','list')).json()).links,[]);
 assert.equal((await request('manager','addGlobal',{handle:'@Example'})).status,200);
 assert.equal((await request('manager','addGlobal',{handle:'example'})).status,400);
 assert.equal((await request('manager','addGlobal',{handle:'second'})).status,200);
 const save={handle:'example',day:today,followers:55,views:100,likes:5,comments:3};
 assert.equal((await request('manager','save',{...save,likes:-5})).status,400);
 assert.equal((await request('manager','save',save)).status,200);
 assert.equal((await request('client','list',{},'client-report')).status,403);
 const viewer={email:'client@example.com',handle:'example'};
 assert.equal((await request('manager','save',{...save,handle:'second',views:888})).status,200);
 assert.equal((await request('manager','grant',viewer)).status,200);
 const directory=await (await request('manager','list')).json();
 assert.deepEqual(directory.clients,[{email:viewer.email,name:viewer.email,handles:['example']}]);
 assert.equal((await request('client','clientSave',{email:viewer.email,name:'Client',handles:['second']})).status,403);
 assert.equal((await request('manager','clientSave',{email:viewer.email,name:'Client',handles:['example','second']})).status,200);
 assert.equal((await request('manager','clientSave',{email:viewer.email,name:'Duplicate',handles:[],create:'1'})).status,400);
 assert.equal((await request('manager','clientSave',{email:viewer.email,name:'Client',handles:['unknown']})).status,400);
 assert.deepEqual((await (await request('client','list',{},'client-report')).json()).pages,['example','second']);
 assert.equal((await request('manager','clientSave',{email:viewer.email,name:'Client',handles:['example']})).status,200);
 assert.equal((await request('client','grant',{...viewer,handle:'second'})).status,403);
 const report=await (await request('client','list',{},'client-report')).json();
 assert.deepEqual(report.pages,['example']);
 assert.deepEqual(report.daily.map(d=>d.views),[100]);
 assert.equal((await request('client','list',{handle:'second',excel:true},'client-report')).status,403);
 assert.equal((await request('manager','grant',{...viewer,handle:'second'})).status,200);
 assert.deepEqual((await (await request('client','list',{},'client-report')).json()).pages,['example','second']);
 assert.equal((await request('manager','revoke',viewer)).status,200);
 assert.deepEqual((await (await request('client','list',{},'client-report')).json()).pages,['second']);
 assert.equal((await request('manager','removeGlobal',{handle:'second'})).status,200);
 assert.equal((await request('client','list',{},'client-report')).status,403);
});

test('period gains include the opening interval and exclude the next IST day',()=>{
 const media=['old','new','unmeasured'].map(media=>({handle:'fan',media,day:media==='new'?'2026-12-19':'2026-12-18'}));
 const reading=(media,recorded_at,views)=>({handle:'fan',media,recorded_at,views,likes:0,comments:0});
 const samples=[
  reading('old','2026-12-18T18:29:00Z',900),
  reading('old','2026-12-19T00:00:00Z',1000),
  reading('old','2026-12-19T12:00:00Z',1300),
  reading('old','2026-12-19T18:30:00Z',2000),
  reading('new','2026-12-19T03:00:00Z',100),
  reading('unmeasured','2026-12-19T03:00:00Z',700)
 ];
 const result=reelGains(media,samples,'2026-12-19','2026-12-19');
 assert.deepEqual(result.reels.map(r=>r.views),[400,100,null]);
 assert.deepEqual(result.gainDays,[{day:'2026-12-19',views:500,likes:0,comments:0}]);
 assert.deepEqual(reelGains(media,samples,'2026-12-18','2026-12-19').gainDays.at(-1),result.gainDays[0]);
});

test('daily reel gains match weekly, monthly and overall reports across partial syncs',async t=>{
 const db=new DatabaseSync(':memory:');
 t.after(()=>db.close());
 const adapter={exec:s=>db.exec(s)};
 for(const method of ['get','run','all'])adapter[method]=(s,...args)=>db.prepare(s)[method](...args);
 const {admin,report}=await clientReports(adapter,[{token:'mock',handle:'page'}]);
 const email='test@example.com';
 await admin({handle:'page',email,action:'grant'});
 db.prepare("INSERT INTO page_media(handle,media,day) VALUES('page','1',?)").run(dayAt(-35));
 const midnight=Date.parse(dayAt()+'T00:00:00+05:30');
 const insert=db.prepare("INSERT INTO reel_readings VALUES('page','1',?,?,?,?)");
 for(const [offset,v,l,c] of [[-86400001,50,10,5],[-1,100,null,6],[0,1756,12,5],[86400000,9999,500,100]]){
  insert.run(new Date(midnight+offset).toISOString(),v,l,c);
 }
 const expected={day:dayAt(),views:1656,likes:2,comments:-1};
 for(const filter of [{from:dayAt()},{from:dayAt(-6)},{from:dayAt(-29)},{from:dayAt().slice(0,8)+'01'},{overall:true}]){
  const data=await report(email,filter);
  assert.deepEqual(data.gainDays.at(-1),expected);
  for(const metric of ['views','likes','comments']){
   assert.equal(data.reels[0][metric],data.gainDays.reduce((n,d)=>n+(d[metric]??0),0));
  }
 }
});

test('latest reel scope uses publication time per page as of the selected end date',()=>{
 const media=Array.from({length:6},(_,index)=>({handle:'fan',media:String(index),day:'2026-12-19',published_at:'2026-12-19T0'+index+':00:00Z'}));
 media.push({handle:'other',media:'other',day:'2026-12-18',published_at:'2026-12-18T03:00:00Z'});
 media.push({handle:'fan',media:'future',day:'2026-12-20',published_at:'2026-12-20T00:00:00Z'});
 const latest=selectReels(media,'2026-12-19','latest');
 assert.deepEqual(latest.media.map(row=>row.media),['5','other']);
 assert.deepEqual(selectReels(media,'2026-12-19','latest5').media.map(row=>row.media),['5','4','3','2','1','other']);
 const key=latest.options.find(row=>row.media==='2').key;
 assert.deepEqual(selectReels(media,'2026-12-19','specific',key).media.map(row=>row.media),['2']);
 media[0].published_at=null;
 assert.deepEqual(selectReels(media,'2026-12-19','latest').unranked,['fan']);
});

test('existing reports migrate once and survive Socials deletion',async t=>{
 const db=new DatabaseSync(':memory:');
 t.after(()=>db.close());
 db.exec(`CREATE TABLE campaigns(id INTEGER PRIMARY KEY,title TEXT,start_date TEXT,end_date TEXT);
 INSERT INTO campaigns VALUES(7,'Old',NULL,NULL),(8,'Other',NULL,NULL);
 CREATE TABLE client_access(campaign INTEGER REFERENCES campaigns(id) ON DELETE CASCADE,email TEXT);
 INSERT INTO client_access VALUES(7,'old@example.com');
 CREATE TABLE client_daily(campaign INTEGER,handle TEXT,day TEXT,followers INTEGER,views INTEGER,likes INTEGER,comments INTEGER,source TEXT,updated TEXT);
 INSERT INTO client_daily VALUES(8,'example','${dayAt()}',12,99,5,6,'Manual','2025-01-01');
 INSERT INTO client_daily VALUES(7,'example','${dayAt()}',12,34,5,6,'Manual','2026-01-01');`);
 const adapter={exec:s=>db.exec(s)};
 for(const method of ['get','run','all'])adapter[method]=(s,...args)=>db.prepare(s)[method](...args);
 await clientReports(adapter);
 db.exec('DELETE FROM campaigns WHERE id=7');
 const {admin,report}=await clientReports(adapter);
 const dashboard=await admin({action:'list'});
 assert.deepEqual(dashboard.links[0].previous,['old@example.com']);
 assert.equal(dashboard.rows.length,1);
 assert.equal(dashboard.rows[0].views,34);
 await assert.rejects(report('old@example.com',{}),{status:403});
 await admin({action:'grant',handle:'example',email:'old@example.com'});
 assert.equal((await report('old@example.com',{})).daily[0].views,34);
});

test('Instagram sync, date selection, page isolation, XLSX and revocation',async t=>{
 const db=new DatabaseSync(':memory:');
 t.after(()=>db.close());
 db.exec("CREATE TABLE campaigns(id INTEGER PRIMARY KEY,title TEXT,start_date TEXT,end_date TEXT); INSERT INTO campaigns VALUES(1,'First',NULL,NULL),(2,'Private',NULL,NULL)");
 const adapter={exec:s=>db.exec(s)};
 for(const method of ['get','run','all'])adapter[method]=(s,...args)=>db.prepare(s)[method](...args);
 const mock=async url=>Response.json(url.endsWith('followers_count')?{id:'123',username:'page',profile_picture_url:'https://cdn.example/avatar.jpg',followers_count:600}:url.includes('/media?')?{data:[{id:'9',media_product_type:'REELS',permalink:'https://www.instagram.com/reel/test/',timestamp:new Date().toISOString(),like_count:2,comments_count:1}]}:url.includes('/9/insights')?{data:[{values:[{value:80}]}]}:{data:['views','likes','comments'].map(name=>({name,total_value:{value:10}}))});
 const {admin,report,refresh}=await clientReports(adapter,[{campaign:1,token:'secret',handle:'page'}],mock);
 const email='test@example.com';
 await admin({handle:"page",email,action:'grant'});
 await refresh();await refresh();
 const settings=await admin({campaign:1,action:'list'});
 assert.equal(settings.links[0].status,'Synced');
 assert.equal(JSON.stringify(settings).includes('secret'),false);
 const data=await report(email,{});
 assert.deepEqual(data.photos,{page:'https://cdn.example/avatar.jpg'});
 assert.equal(settings.links[0].photo,data.photos.page);
 await admin({action:'addGlobal',handle:'private'});
 db.exec("INSERT INTO page_photos VALUES('private','https://cdn.example/private.jpg')");
 assert.deepEqual((await report(email,{})).photos,data.photos);
 assert.equal(data.daily.length,7);
 assert.equal(data.daily[0].followers,600);
 assert.equal(data.daily[1].followers,null);
 assert.equal(data.reels[0].views,80);
 assert.equal((await report(email,{from:dayAt()})).daily.length,1);
 assert.equal(JSON.stringify(data).includes('secret'),false);
 const book=new ExcelJS.Workbook();
 await book.xlsx.load(await workbook(data));
 assert.equal(book.worksheets[0].rowCount,8);
 db.prepare("INSERT INTO page_daily VALUES('page',?,NULL,1,2,3,'Instagram','today')").run(dayAt(-400));
 const overall=await report(email,{overall:true});
 assert.equal(overall.from,dayAt(-400));
 assert.equal(overall.daily.length,8);
 await assert.rejects(report(email,{overall:true,handle:"other"}),{status:403});
 await assert.rejects(report(email,{handle:"other"}),{status:403});
 await admin({handle:"page",email,action:'revoke'});
 await assert.rejects(report(email,{}),{status:403});
});

test('reel sync paginates, deduplicates and preserves honest totals for export',async t=>{
 const db=new DatabaseSync(':memory:');
 t.after(()=>db.close());
 const adapter={exec:s=>db.exec(s)};
 for(const method of ['get','run','all'])adapter[method]=(s,...args)=>db.prepare(s)[method](...args);
 const item=id=>({id,media_product_type:'REELS',permalink:'https://www.instagram.com/reel/'+id+'/',timestamp:new Date().toISOString(),like_count:2,comments_count:1});
 let pageRequests=0,failed=false;
 const mock=async url=>{
  const {pathname,searchParams}=new URL(url);
  if(pathname.endsWith('/me'))return Response.json({id:'123',username:'page',followers_count:10});
  if(pathname.endsWith('/media')){
   pageRequests++;
   return Response.json(searchParams.get('after')==='cursor'?{data:[item('9'),item('10'),item('11')]}:{data:[item('9')],paging:{next:'https://graph.instagram.com/next',cursors:{after:'cursor'}}});
  }
  if(pathname.endsWith('/123/insights'))return Response.json({data:['views','likes','comments'].map(name=>({name,total_value:{value:10000}}))});
  if(pathname.endsWith('/11/insights')||failed&&pathname.endsWith('/9/insights'))return Response.json({error:{code:100}},{status:400});
  return Response.json({data:[{name:'views',values:[{value:pathname.endsWith('/9/insights')?1172:328}]}]});
 };
 const {admin,report,refresh}=await clientReports(adapter,[{token:'mock',handle:'page'}],mock);
 await admin({handle:'page',email:'test@example.com',action:'grant'});
 await refresh();
 failed=true;
 await refresh();
 assert.equal(pageRequests,4);
 const data=await report('test@example.com',{});
 assert.equal(data.reels.length,3);
 assert.equal(data.reels.reduce((n,r)=>n+Number(r.views??0),0),1500);
 const specific=await report('test@example.com',{reelScope:'specific',reelKey:data.reelOptions.find(row=>row.media==='9').key});
 assert.equal(specific.reels.length,1);
 assert.equal(specific.reels[0].views,1172);
 assert.equal(specific.gainDays.reduce((sum,row)=>sum+(row.views??0),0),1172);
 const latest=await report('test@example.com',{reelScope:'latest'});
 assert.equal(latest.reels.length,1);
 assert.equal((await admin({action:'list',reelScope:'specific',reelKey:specific.reelKey})).reels[0].media,'9');
 assert.equal(data.reels.find(r=>r.link.endsWith('/11/')).views,null);
 assert.ok(data.sync[0].status.includes('Reel metrics incomplete'));
 assert.equal((await admin({action:'list'})).reels.length,3);
 const book=new ExcelJS.Workbook();
 await book.xlsx.load(await workbook(data));
 const totals=book.getWorksheet('Reel totals');
 assert.equal(totals.getRow(3).getCell(3).value,1500);
 assert.equal(totals.getRow(3).getCell(6).value,1);
 assert.equal(book.getWorksheet('Account Insights').getRow(2).getCell(4).value,10000);
});
