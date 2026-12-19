import {fail,field,googleIdentity,body,json,firebase,configured} from '../shared/http.mjs';
import {openDatabase} from '../shared/database.mjs';
import { createServer } from 'node:http';
const port = Number(process.env.PORT || 5201);
import {hosted,readOnly,migrate,verificationOnly} from '../shared/mode.mjs';
let ready=false;
const started=Date.now();
function startup(stage){
 console.log('[startup] '+stage+' ('+(Date.now()-started)+'ms)');
}
const server=createServer((req,res)=>{
 if(ready){
  if(verificationOnly(req,res,'client'))return;
  return handleRequest(req,res);
 }
 res.writeHead(503,{'Content-Type':'application/json','Cache-Control':'no-store','Retry-After':'5'});
 res.end('{"ok":false,"error":"Service starting"}');
});
await new Promise((resolve,reject)=>{
 server.once('error',reject);
 server.listen(port,hosted?'0.0.0.0':'127.0.0.1',()=>{
  server.off('error',reject);
  startup('Listening on '+server.address().port+'; opening database');
  resolve();
 });
});
const db = await openDatabase();
const clientAdmins=new Set((process.env.CLIENT_ADMIN_EMAILS??process.env.PR_ADMIN_EMAILS??'').split(',').map(v=>v.trim().toLowerCase()).filter(Boolean));
const {get}=db;
if(hosted && (!configured || !db.postgres))throw Error('Client hosting requires Firebase and PostgreSQL');
const temporaryPreview=false;
import {clientReports,workbook} from './client.mjs';
startup('Initializing client reports');
const loadReports=()=>clientReports(db,JSON.parse(process.env.IG_ACCOUNTS||'[]'),fetch,process.env,migrate,!readOnly);
const reports=readOnly?await loadReports():await db.transaction(loadReports);
if(!readOnly && process.env.RUN_INSTAGRAM_SYNC==='true' && (process.env.IG_ACCOUNTS||process.env.IG_TOKEN_KEY)){
 const sync=()=>reports.refresh().catch(()=>console.warn('Instagram sync unavailable'));
 void sync();
 setInterval(sync,6*3600000).unref();
}
const handleRequest = (async (req,res) => {
 res.setHeader('X-Content-Type-Options','nosniff');
 try {
  const path=new URL(req.url,'http://127.0.0.1').pathname;
  if((path==='/api/client-report'||path==='/api/client-management')&&req.method==='POST'){
   if(!configured)fail('Google sign-in is not configured.',503);
   const data=await body(req);
   const {email}=await googleIdentity(field(data.idToken,'Firebase token',10000));
   if(path==='/api/client-management'){
    if(!clientAdmins.has(email))fail('This Google account does not have Madds Client admin access.',403);
    if(['instagramStart','instagramFinish','instagramSync'].includes(data.action)){
     return json(res,200,await reports.instagramAction(email,data));
    }
    return json(res,200,await db.transaction(()=>reports.admin(data)));
   }
   const report=await reports.report(email,data);
   if(data.excel===true){
    const file=await workbook(report);
    res.writeHead(200,{'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','Cache-Control':'no-store'});
    return res.end(file);
   }
   return json(res,200,report);
  }
  if(req.method==='GET'&&path==='/api/firebase-config')return json(res,200,{firebase:configured?firebase:null,temporaryPreview});
  if (req.method === 'GET' && path === '/health') {
   // The public workspace picker can wait for readiness without sending credentials.
   res.setHeader('Access-Control-Allow-Origin','*');
   try {await get('SELECT 1');return json(res,200,readOnly?{ok:true,service:'client',readOnly:true}:{ok:true});}
   catch{return json(res,503,{ok:false});}
  }
  fail('Not found.',404);
 } catch (error) {
  if (!error.status) console.error(error);
  json(res,error.status ?? 500,{error:error.status ? error.message : 'Something went wrong. Try again.'});
 }
});
await get('SELECT handle,account_id,status,photo FROM ig_library LEFT JOIN page_sync USING(handle) LEFT JOIN page_photos USING(handle) LIMIT 0');
await get('SELECT page_access.email,page_daily.day FROM page_access,page_daily LIMIT 0');
ready=true;
startup('Database ready');
console.log('Client API listening on '+port);
