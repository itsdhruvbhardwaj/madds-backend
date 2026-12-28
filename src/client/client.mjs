import {instagram} from './instagram.mjs';
import ExcelJS from 'exceljs';
import {reelGains,selectReels} from './reel-gains.mjs';

const dayMs=86400000;
export const dayAt=(offset=0)=>new Date(Date.now()+19800000+offset*dayMs).toISOString().slice(0,10);
function reject(message,status=400){throw Object.assign(new Error(message),{status})}
function count(value){
 if(!Number.isSafeInteger(value)||value<0)reject('Enter a non-negative whole number for each metric.');
 return value;
}
function validDay(day){
 return /^\d{4}-\d\d-\d\d$/.test(day)&&Number.isFinite(Date.parse(day))&&new Date(day).toISOString().startsWith(day);
}

export async function clientReports(db,accounts=[],fetcher=fetch,env=process.env,migrate=true,initializeReporting=true){
 const {exec,run,all,get}=db;
 // One-time copy. Reporting rows must survive deletion of the original Socials campaign.
 const exists=async name=>!!await get(db.postgres?
  'SELECT 1 FROM information_schema.tables WHERE table_schema=current_schema() AND table_name=?':
  "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",name);
 if(migrate){
 const firstRun=!await exists('client_projects');
 const dailySchema=`CREATE TABLE IF NOT EXISTS report_daily(
 campaign INTEGER REFERENCES client_projects(id) ON DELETE CASCADE, handle TEXT, day TEXT,
 followers BIGINT, views BIGINT, likes BIGINT, comments BIGINT,
 source TEXT NOT NULL, updated TEXT NOT NULL, PRIMARY KEY(campaign,handle,day));`;
 await exec(`
 CREATE TABLE IF NOT EXISTS client_projects(
 id INTEGER PRIMARY KEY, title TEXT NOT NULL, client TEXT NOT NULL, description TEXT NOT NULL,
 start_date TEXT,end_date TEXT);

 CREATE TABLE IF NOT EXISTS report_settings(
 campaign INTEGER PRIMARY KEY REFERENCES client_projects(id) ON DELETE CASCADE, title TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS report_pages(
 campaign INTEGER REFERENCES client_projects(id) ON DELETE CASCADE, handle TEXT, enabled INTEGER NOT NULL,
 status TEXT, checked TEXT, PRIMARY KEY(campaign,handle));
 CREATE TABLE IF NOT EXISTS report_access(
 campaign INTEGER REFERENCES client_projects(id) ON DELETE CASCADE, email TEXT NOT NULL, PRIMARY KEY(campaign,email));
 ${dailySchema}
 CREATE TABLE IF NOT EXISTS report_media(
 campaign INTEGER REFERENCES client_projects(id) ON DELETE CASCADE, handle TEXT, media TEXT, day TEXT,
 link TEXT, views BIGINT, likes BIGINT, comments BIGINT, updated TEXT, PRIMARY KEY(campaign,media));`);
 if(firstRun&&await exists('campaigns')){
  const old=[];
  for(const suffix of ['access','settings','pages','daily','media']){
   if(await exists('client_'+suffix))old.push(suffix);
  }
  const ids=new Set(accounts.map(a=>a.campaign).filter(Number.isSafeInteger));
  for(const suffix of old){
   for(const {campaign} of await all('SELECT DISTINCT campaign FROM client_'+suffix))ids.add(campaign);
  }
  for(const id of ids)await run(`INSERT INTO client_projects(id,title,client,description,start_date,end_date)
   SELECT id,title,'','',start_date,end_date FROM campaigns WHERE id=?`,id);
  for(const suffix of old)await exec(`INSERT INTO report_${suffix} SELECT * FROM client_${suffix}
   WHERE campaign IN (SELECT id FROM client_projects)`);
  await exec(`INSERT INTO report_pages(campaign,handle,enabled)
   SELECT DISTINCT campaign,handle,1 FROM report_daily WHERE source='Manual'
   ON CONFLICT(campaign,handle) DO NOTHING`);
 }
 // Existing installations required all three activity counts, even for a follower snapshot.
 // Startup runs inside the database transaction.
 if(db.postgres){
  if(await get("SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='report_daily' AND column_name='views' AND is_nullable='NO'")){
   await exec('ALTER TABLE report_daily ALTER COLUMN views DROP NOT NULL, ALTER COLUMN likes DROP NOT NULL, ALTER COLUMN comments DROP NOT NULL');
  }
 }else if((await all('PRAGMA table_info(report_daily)')).some(c=>c.name==='views'&&c.notnull)){
  await exec(`ALTER TABLE report_daily RENAME TO report_daily_previous;
   ${dailySchema}
   INSERT INTO report_daily SELECT * FROM report_daily_previous;
   DROP TABLE report_daily_previous;`);
 }
 }
 const ig=await instagram(db,fetcher,env,migrate);
 if(migrate){
 // Copy project history once. A previous grant never implies access to a whole account.
 if(!await exists('page_daily')){
  await exec(`CREATE TABLE page_daily(handle TEXT,day TEXT,followers BIGINT,views BIGINT,likes BIGINT,comments BIGINT,
   source TEXT NOT NULL,updated TEXT NOT NULL,PRIMARY KEY(handle,day));
   CREATE TABLE page_media(handle TEXT,media TEXT,day TEXT,link TEXT,views BIGINT,likes BIGINT,comments BIGINT,updated TEXT,PRIMARY KEY(handle,media));
   CREATE TABLE page_access(handle TEXT REFERENCES ig_library(handle) ON DELETE CASCADE,email TEXT,PRIMARY KEY(handle,email));
   CREATE TABLE page_sync(handle TEXT PRIMARY KEY REFERENCES ig_library(handle) ON DELETE CASCADE,status TEXT,checked TEXT);
   INSERT INTO ig_library(handle) SELECT DISTINCT handle FROM report_pages WHERE enabled=1 ON CONFLICT DO NOTHING;
   INSERT INTO page_daily SELECT handle,day,followers,views,likes,comments,source,updated FROM
    (SELECT *,ROW_NUMBER() OVER(PARTITION BY handle,day ORDER BY updated DESC,campaign DESC) AS seq FROM report_daily) ranked WHERE seq=1;
   INSERT INTO page_media SELECT handle,media,day,link,views,likes,comments,updated FROM
    (SELECT *,ROW_NUMBER() OVER(PARTITION BY handle,media ORDER BY updated DESC,campaign DESC) AS seq FROM report_media) ranked WHERE seq=1;`);
 }
 await exec('CREATE TABLE IF NOT EXISTS page_photos(handle TEXT PRIMARY KEY REFERENCES ig_library(handle) ON DELETE CASCADE,photo TEXT NOT NULL)');
 for(const account of accounts)await run('INSERT INTO ig_library(handle) VALUES(?) ON CONFLICT DO NOTHING',account.handle);
 }
 // Additive feature tables only. Existing PR and reporting schemas stay intact.
 if(initializeReporting){
  const seed=!await exists('reel_readings');
  await exec(`CREATE TABLE IF NOT EXISTS reel_readings(
   handle TEXT NOT NULL,media TEXT NOT NULL,recorded_at TEXT NOT NULL,views BIGINT,likes BIGINT,comments BIGINT,
   PRIMARY KEY(handle,media,recorded_at));
   CREATE INDEX IF NOT EXISTS reel_readings_period ON reel_readings(handle,recorded_at);
   CREATE TABLE IF NOT EXISTS client_directory(email TEXT PRIMARY KEY,name TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS reel_publication(handle TEXT NOT NULL,media TEXT NOT NULL,published_at TEXT NOT NULL,PRIMARY KEY(handle,media));`);
  if(seed)for(const row of await all('SELECT * FROM page_media')){
   if(Number.isFinite(Date.parse(row.updated)))await run('INSERT INTO reel_readings VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING',
    row.handle,row.media,new Date(row.updated).toISOString(),row.views,row.likes,row.comments);
  }
  await exec('INSERT INTO client_directory(email,name) SELECT DISTINCT email,email FROM page_access WHERE 1=1 ON CONFLICT(email) DO NOTHING');
 }
 async function gains(handles,from,to,reelScope='all',reelKey=''){
  if(!['all','latest','latest5','specific'].includes(reelScope)||typeof reelKey!=='string'||reelKey.length>512)reject('Invalid reel filter.');
  if(!handles.length)return {reels:[],gainDays:[],reelOptions:[],reelScope,reelKey:'',unranked:[]};
  const scope='handle IN ('+handles.map(()=>'?').join(',')+')';
  const start=new Date(Date.parse(from+'T00:00:00+05:30')).toISOString();
  const end=new Date(Date.parse(to+'T00:00:00+05:30')+dayMs).toISOString();
  const media=await all('SELECT handle,media,day,link,published_at FROM page_media LEFT JOIN reel_publication USING(handle,media) WHERE '+scope,...handles);
  const selection=selectReels(media,to,reelScope,reelKey);
  // A partial sync can leave each metric with a different last valid reading.
  const prior=['views','likes','comments'].map(metric=>`(
   SELECT p.recorded_at FROM reel_readings p
   WHERE p.handle=k.handle AND p.media=k.media AND p.recorded_at<?
    AND p.${metric} BETWEEN 0 AND 9007199254740991
   ORDER BY p.recorded_at DESC LIMIT 1)`);
  const snapshots=await all(`WITH period AS (
   SELECT * FROM reel_readings WHERE ${scope} AND recorded_at>=? AND recorded_at<?
  )
  SELECT * FROM period
  UNION ALL
  SELECT r.* FROM (SELECT DISTINCT handle,media FROM period) k
  JOIN reel_readings r ON r.handle=k.handle AND r.media=k.media
   AND r.recorded_at IN (${prior.join(',')})`,...handles,start,end,start,start,start);
  return {...reelGains(selection.media,snapshots,from,to),reelOptions:selection.options,reelScope,reelKey:selection.selected,unranked:selection.unranked};
 }
 async function pages(){
  const rows=await all('SELECT handle,account_id,status,checked,photo FROM ig_library LEFT JOIN page_sync USING(handle) LEFT JOIN page_photos USING(handle) ORDER BY handle');
  return rows.map(({handle,account_id,status,checked,photo})=>({handle,status,checked,photo,oauth:!!account_id,
   manual:!account_id&&!accounts.some(a=>a.handle===handle)}));
 }
 async function save(handle,day,{followers,views,likes,comments},source){
  if(!/^[a-z0-9._]{1,30}$/.test(handle)||!validDay(day)||day>dayAt())reject('Check the Instagram handle and date.');
  const activity=value=>source==='Instagram'&&value==null?null:count(value);
  await run(`INSERT INTO page_daily VALUES(?,?,?,?,?,?,?,?)
   ON CONFLICT(handle,day) DO UPDATE SET followers=COALESCE(excluded.followers,page_daily.followers),
   views=COALESCE(excluded.views,page_daily.views), likes=COALESCE(excluded.likes,page_daily.likes),
   comments=COALESCE(excluded.comments,page_daily.comments),source=excluded.source,updated=excluded.updated
   WHERE page_daily.source=excluded.source OR
   (excluded.views IS NOT NULL AND excluded.likes IS NOT NULL AND excluded.comments IS NOT NULL)`,
   handle,day,followers===null?null:count(followers),activity(views),activity(likes),activity(comments),source,new Date().toISOString());
 }
 async function sync(account){
  const {token}=account;
  const graph=async(path,params)=>{
   const host=account.unified?'https://graph.facebook.com/':'https://graph.instagram.com/';
   const url=new URL(host+(env.IG_VERSION||'v24.0')+'/'+path);
   url.search=new URLSearchParams(params);
   const response=await fetcher(url.href,{redirect:'error',headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(15000)});
   if(!response.ok){
    const code=(await response.json().catch(()=>null))?.error?.code;
    const detail=Number.isInteger(code)?'Meta error '+code:'HTTP '+response.status;
    throw Object.assign(Error('Instagram request failed'),{detail,code});
   }
   return response.json();
  };
  const profile=account.unified?account.accountId:'me';
  let me;
  try{me=await graph(profile,{fields:'id,username,profile_picture_url,followers_count'})}
  catch(error){
   if(![100,10,200].includes(error.code))throw error;
   me=await graph(profile,{fields:'id,username,followers_count'});
  }
  const handle=me.username.toLowerCase();
  if((account.accountId&&String(me.id)!==account.accountId)||handle!==account.handle||!/^\d+$/.test(me.id))reject('Instagram account mismatch.');
  if(Object.hasOwn(me,'profile_picture_url')){
   const url=me.profile_picture_url;
   if(typeof url==='string'&&URL.canParse(url)&&new URL(url).protocol==='https:'){
    await run('INSERT INTO page_photos VALUES(?,?) ON CONFLICT(handle) DO UPDATE SET photo=excluded.photo',handle,url);
   }else await run('DELETE FROM page_photos WHERE handle=?',handle);
  }
  const issues=new Set();
  const valid=v=>Number.isSafeInteger(v)&&v>=0;
  const names=['views','likes','comments'];
  for(let n=0;n<7;n++){
   const day=dayAt(-n);

   const since=(Date.parse(day)-19800000)/1000;
   const metrics={followers:n===0&&valid(me.followers_count)?me.followers_count:null};
   if(n===0&&metrics.followers===null)issues.add('followers unavailable');
   const read=async metric=>{
    const {data}=await graph(me.id+'/insights',{metric,period:'day',metric_type:'total_value',since,until:Math.min(since+86400,Math.floor(Date.now()/1000))});
    for(const m of data){
     const value=m.total_value?.value??(m.values?.length===1?m.values[0].value:null);
     if(names.includes(m.name)&&valid(value))metrics[m.name]=value;
    }
   };
   try{await read(names.join(','))}
   catch(error){
    // Meta can reject the whole batch for one unsupported metric.
    if(error.code===100){
     for(const name of names){
      try{await read(name)}catch(e){issues.add(e.detail||'Insights request failed')}
     }
    }else issues.add(error.detail||'Insights request failed');
   }
   for(const name of names)if(metrics[name]==null)issues.add(name+' unavailable');
   if(Object.values(metrics).some(valid))await save(handle,day,metrics,'Instagram');
  }
  // Fetch every available page of reels. Reconstruct requests using only the
  // cursor so tokens and credentials stay on the configured Graph host.
  const cursors=new Set(),seen=new Set();
  let after;
  do{
   let page;
   try{page=await graph(me.id+'/media',{fields:'id,media_product_type,permalink,timestamp,like_count,comments_count',limit:25,...(after?{after}:{})})}
   catch{issues.add('Reel listing incomplete');break}
   if(!Array.isArray(page.data)){issues.add('Reel listing incomplete');break}
   for(const item of page.data){
    if(item.media_product_type!=='REELS'||!/^https:\/\/www\.instagram\.com\//.test(item.permalink)||seen.has(item.id))continue;
    if(!item.id||!Number.isFinite(Date.parse(item.timestamp))){issues.add('Reel listing incomplete');continue}
    seen.add(item.id);
    const day=new Date(Date.parse(item.timestamp)+19800000).toISOString().slice(0,10);
    let views=null;
    try{
     const insights=await graph(item.id+'/insights',{metric:'views'});
     const metric=insights.data?.find(row=>row.name==='views')??(insights.data?.length===1&&!insights.data[0]?.name?insights.data[0]:null);
     const value=metric?.total_value?.value??metric?.values?.[0]?.value;
     if(valid(value))views=value;
    }catch{}
    const likes=valid(item.like_count)?item.like_count:null,comments=valid(item.comments_count)?item.comments_count:null;
    if([views,likes,comments].some(value=>value==null))issues.add('Reel metrics incomplete');
    const recordedAt=new Date().toISOString();
    await run(`INSERT INTO page_media VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(handle,media) DO UPDATE SET
     day=excluded.day,link=excluded.link,views=excluded.views,likes=excluded.likes,comments=excluded.comments,updated=excluded.updated
     WHERE excluded.views IS NOT NULL AND excluded.likes IS NOT NULL AND excluded.comments IS NOT NULL`,
     handle,item.id,day,item.permalink,views,likes,comments,recordedAt);
    await run('INSERT INTO reel_publication VALUES(?,?,?) ON CONFLICT(handle,media) DO UPDATE SET published_at=excluded.published_at',handle,item.id,new Date(item.timestamp).toISOString());
    if([views,likes,comments].some(value=>value!=null))await run('INSERT INTO reel_readings VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING',handle,item.id,recordedAt,views,likes,comments);
   }
   if(!page.paging?.next)break;
   after=page.paging.cursors?.after;
   if(typeof after!=='string'||!after||cursors.has(after)){issues.add('Reel listing incomplete');break}
   cursors.add(after);
  }while(true);
  return issues.size?'Partial - '+[...issues].join(', '):'Synced';
 }
 const jobs=new Map();
 function refreshPage(page){
  const {handle}=page;
  if(jobs.has(handle))return jobs.get(handle);
  const job=(async()=>{
   let status;
   try{
    const account=page.oauth?await ig.credentials(handle):accounts.find(a=>a.handle===handle);
    status=await sync(account);
   }catch(error){status=error.detail?'Failed - '+error.detail:'Failed - check permissions or reconnect'}
   await run(`INSERT INTO page_sync VALUES(?,?,?) ON CONFLICT(handle)
    DO UPDATE SET status=excluded.status,checked=excluded.checked`,handle,status,new Date().toISOString());
  })().catch(()=>console.warn('Instagram sync interrupted')).finally(()=>jobs.delete(handle));
  jobs.set(handle,job);
  return job;
 }
 async function refresh(){
  for(const page of await pages())if(!page.manual)await refreshPage(page);
 }
 async function instagramAction(email,data){
  if(data.action==='instagramSync'){
   const page=(await pages()).find(p=>p.handle===data.handle&&!p.manual);
   if(!page)reject('Connect this page first.');
   void refreshPage(page);
   return {queued:true};
  }
  const result=await ig.authorize(email,data);
  if(data.action==='instagramFinish')void refreshPage({handle:result.handle,oauth:true});
  return result;
 }
 async function admin({action,email,handle,day,...metrics}){
  if(action==='clientSave'||action==='clientRemove'){
   email=String(email||'').trim().toLowerCase();
   if(!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)||email.length>254)reject('Enter a valid Google email.');
   if(action==='clientRemove'){
    await run('DELETE FROM page_access WHERE email=?',email);
    await run('DELETE FROM client_directory WHERE email=?',email);
   }else{
    const name=String(metrics.name||'').trim();
    if(!name||name.length>160)reject('Enter a client name.');
    if(!Array.isArray(metrics.handles)||metrics.handles.some(h=>typeof h!=='string'))reject('Select valid fanpages.');
    const allowed=new Set((await pages()).map(p=>p.handle));
    const selected=[...new Set(metrics.handles)];
    if(selected.some(h=>!allowed.has(h)))reject('Unknown fanpage.');
    if(metrics.create==='1'&&await get('SELECT 1 FROM client_directory WHERE email=?',email))reject('This client already exists. Open their entry to edit access.');
    await run('INSERT INTO client_directory(email,name) VALUES(?,?) ON CONFLICT(email) DO UPDATE SET name=excluded.name',email,name);
    await run('DELETE FROM page_access WHERE email=?',email);
    for(const page of selected)await run('INSERT INTO page_access VALUES(?,?) ON CONFLICT DO NOTHING',page,email);
   }
  }else if(action!=='list'){
   handle=String(handle??'').trim().replace(/^@/,'').toLowerCase();
   if(!/^[a-z0-9._]{1,30}$/.test(handle))reject('Enter an Instagram username.');
   const page=(await pages()).find(p=>p.handle===handle);
   if(action==='addGlobal'){
    if(page)reject('This account is already in your library.');
    await run('INSERT INTO ig_library(handle) VALUES(?)',handle);
   }else if(!page)reject('Unknown fanpage.');
   else if(action==='grant'||action==='revoke'){
    email=String(email||'').trim().toLowerCase();
    if(!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)||email.length>254)reject('Enter a valid Google email.');
    await run(action==='grant'?'INSERT INTO page_access VALUES(?,?) ON CONFLICT DO NOTHING':'DELETE FROM page_access WHERE handle=? AND email=?',handle,email);
    if(action==='grant')await run('INSERT INTO client_directory(email,name) VALUES(?,?) ON CONFLICT DO NOTHING',email,email);
   }else if(action==='save'){
    if(!validDay(day))reject('Select a valid date.');
    if(!page.manual)reject('This page syncs automatically.');
    if(await get("SELECT 1 FROM page_daily WHERE handle=? AND day=? AND source='Instagram'",handle,day))reject('Cannot replace an Instagram record.');
    count(metrics.followers);
    await save(handle,day,metrics,'Manual');
   }else if(action==='remove'){
    await run("DELETE FROM page_daily WHERE handle=? AND day=? AND source='Manual'",handle,day);
   }else if(action==='removeGlobal'){
    if(jobs.has(handle))reject('Wait for sync to finish.');
    if(accounts.some(a=>a.handle===handle))reject('Remove this account from the server configuration first.');
    await run('DELETE FROM ig_pending WHERE handle=?',handle);
    await run('DELETE FROM ig_assignments WHERE handle=?',handle);
    await run('DELETE FROM page_access WHERE handle=?',handle);
    await run('DELETE FROM page_photos WHERE handle=?',handle);
    await run('DELETE FROM ig_library WHERE handle=?',handle);
   }else reject('Unknown action.');
  }
  const access=await all('SELECT handle,email FROM page_access ORDER BY email');
  const previous=await all('SELECT DISTINCT handle,email FROM report_pages JOIN report_access USING(campaign) WHERE enabled=1');
  const links=(await pages()).map(p=>{
   const viewers=access.filter(a=>a.handle===p.handle).map(a=>a.email);
   return {...p,viewers,previous:previous.filter(a=>a.handle===p.handle&&!viewers.includes(a.email)).map(a=>a.email),syncing:jobs.has(p.handle)};
  });
  const clients=(await all('SELECT email,name FROM client_directory ORDER BY name,email')).map(client=>({...client,handles:access.filter(row=>row.email===client.email).map(row=>row.handle)}));
  let from=metrics.from||dayAt(-6),to=metrics.to||dayAt();
  if(metrics.overall===true){
   const first=await get('SELECT MIN(day) AS first_day FROM (SELECT MIN(day) AS day FROM page_media JOIN ig_library USING(handle) UNION ALL SELECT MIN(day) AS day FROM page_daily JOIN ig_library USING(handle)) AS history');
   from=first?.first_day||to;
  }
  if(!validDay(from)||!validDay(to)||from>to||to>dayAt())reject('Choose a valid date range ending today or earlier.');
  const activity=await gains(links.map(page=>page.handle),from,to,metrics.reelScope,metrics.reelKey);
  return {instagramReady:ig.ready,links,today:dayAt(),
   clients,from,to,...activity,
   rows:await all('SELECT d.* FROM page_daily d JOIN ig_library USING(handle) ORDER BY day DESC,handle'),
  };
 }
 async function report(email,{handle='',overall=false,from=dayAt(-6),to=dayAt(),reelScope='all',reelKey=''}){
  const available=(await all('SELECT handle FROM page_access WHERE email=? ORDER BY handle',email)).map(p=>p.handle);
  if(!available.length||typeof handle!=='string'||(handle&&!available.includes(handle)))reject('Ask your administrator for page access.',403);
  const scope=' JOIN page_access USING(handle) WHERE email=?'+(handle?' AND handle=?':'');
  const args=handle?[email,handle]:[email];
  if(overall===true){
   const first=await get(`SELECT MIN(day) AS first_day FROM (
    SELECT MIN(day) AS day FROM page_daily${scope}
    UNION ALL SELECT MIN(day) AS day FROM page_media${scope}
   ) AS history`,...args,...args);
   to=dayAt();
   from=first.first_day||to;
  }
  if(!validDay(from)||!validDay(to)||from>to||to>dayAt()||(overall!==true&&Date.parse(to)-Date.parse(from)>365*dayMs))reject('Choose up to 366 days ending today or earlier.');
  const read=async(table,fields)=>all('SELECT '+fields+' FROM '+table+scope+' AND day BETWEEN ? AND ? ORDER BY day DESC,handle',...args,from,to);
  const photos=Object.fromEntries((await all('SELECT handle,photo FROM page_photos'+scope,...args)).map(r=>[r.handle,r.photo]));
  const sync=await all('SELECT handle,status,checked FROM page_sync'+scope,...args);
  const scopedPages=handle?[handle]:available;
  const activity=await gains(scopedPages,from,to,reelScope,reelKey);
  return {photos,sync,available,handle,from,to,overall:overall===true,pages:scopedPages,today:dayAt(),daily:await read('page_daily','day,handle,followers,views,likes,comments,source,updated'),...activity};
 }
 return {admin,report,refresh,instagramAction};
}

export async function workbook(report){
 const book=new ExcelJS.Workbook();
 for(const [name,rows,keys] of [
  ['Account Insights',report.daily,['day','handle','followers','views','likes','comments','source','updated']],
  ['Reel gains',report.reels,['day','handle','link','views','likes','comments','baseline','updated','coverage','published_at']]
 ]){
  const sheet=book.addWorksheet(name);
  sheet.columns=keys.map(key=>({key,header:key,width:key==='link'?55:24}));
  sheet.getRow(1).font={bold:true};
  for(const row of rows)sheet.addRow(Object.fromEntries(Object.entries(row).map(([k,v])=>[k,v!=null&&['views','likes','comments','followers'].includes(k)?Number(v):v])));
 }
 const summary=book.addWorksheet('Reel totals');
 summary.columns=['handle','reels','views','likes','comments','incomplete reels'].map(key=>({key,header:key,width:25}));
 summary.getRow(1).font={bold:true};
 const selectedPage=report.reelOptions?.find(row=>row.key===report.reelKey)?.handle;
 const grouped=new Map((report.pages||[]).filter(handle=>report.reelScope!=='specific'||handle===selectedPage).map(handle=>[handle,[]]));
 for(const reel of report.reels){
  if(!grouped.has(reel.handle))grouped.set(reel.handle,[]);
  grouped.get(reel.handle).push(reel);
 }
 const total=(handle,rows)=>({
  handle,reels:rows.length,
  ...Object.fromEntries(['views','likes','comments'].map(key=>[key,rows.some(row=>row[key]!=null)?rows.reduce((sum,row)=>sum+Number(row[key]??0),0):null])),
  'incomplete reels':rows.filter(row=>['views','likes','comments'].some(key=>row[key]==null)).length
 });
 for(const [handle,rows] of grouped)summary.addRow(total(handle,rows));
 const grand=summary.addRow(total('Total',report.reels));
 grand.font={bold:true};
 summary.addRow(['Net changes are credited to the later reading’s IST date. Each metric uses its last valid reading, even before the period.']);
 summary.addRow(['Missing metrics are blank and excluded. Account Insights uses a separate metric scope.']);
 summary.addRow(['Reel scope',report.reelScope||'all']);
 if(report.unranked?.length)summary.addRow(['Publication time unavailable for '+report.unranked.join(', ')]);
 return book.xlsx.writeBuffer();
}
