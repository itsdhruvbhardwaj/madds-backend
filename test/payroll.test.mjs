import {salaryReport} from '../src/pr/salary-reports.mjs';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import {studio} from '../test-support/studio.mjs';
import {workMonth,lastClosed,remind} from '../src/pr/payroll.mjs';

test('IST month boundary, grace period and late credits across a year',()=>{
 assert.equal(lastClosed('2027-01-01'),'2026-11');
 assert.equal(lastClosed('2027-01-02'),'2026-12');
 assert.equal(workMonth('2026-12-31 18:29:59','2027-01-01'),'2026-12');
 assert.equal(workMonth('2026-12-31 18:30:00','2027-01-01'),'2027-01');
 assert.equal(workMonth('2026-12-31 18:29:59','2027-01-02'),'2027-01');
 assert.equal(workMonth('2026-11-30 10:20:00','2027-01-01'),'2027-01');
});

test('archived assistance, UPI and cash preferences, partial failures, exports and history',async t=>{
 const {db,api,today,close}=await studio();
 t.after(close);
 async function call(id,path,data,status=200){
  const response=await api(id,path,data);
  const value=await response.json();
  assert.equal(response.status,status,path+' '+(value.error||''));
  return value;
 }
 db.exec(`INSERT INTO salary_months VALUES(2,'2024-01',1,250),(2,'2024-02',2,500),(3,'2024-02',1,325);
 UPDATE users SET active=0,archived_at='2024-04-01' WHERE id=3;`);
 const cash={month:'2024-01',preference:'Cash'};
 await call(2,'claimSalary',{...cash,month:today.slice(0,7)},409);
 await call(2,'claimSalary',{...cash,expectedPaise:251},409);
 assert.equal((await call(1,'state')).claimsPaused,false);
 await call(2,'setSalaryClaims',{mode:'off'},403);
 await call(1,'setSalaryClaims',{mode:'off'});
 assert.equal((await call(2,'state')).claimsPaused,true);
 await call(2,'claimSalary',cash,409);
 await call(1,'salaryReminder',{member:2,month:cash.month},409);
 await call(1,'setSalaryClaims',{mode:'on'});
 await call(2,'claimSalary',{...cash,month:today.slice(0,7)},409);
 await call(2,'claimSalary',cash);
 const member=await call(2,'state');
 assert.equal(member.claims[0].preference,'Cash');
 assert.equal(member.payroll,undefined);
 await call(2,'claimSalary',{month:'2024-02',bank:'legacy'},400);
 await call(2,'claimSalary',{month:'2024-02',preference:'UPI'},400);
 const {default:sharp}=await import('sharp');
 const qr='data:image/jpeg;base64,'+(await sharp({create:{width:400,height:400,channels:3,background:'white'}}).jpeg().toBuffer()).toString('base64');
 const upi={month:'2024-02',preference:'UPI',qr};
 await call(1,'salaryReminder',{member:2,month:'2024-02'});
 await call(1,'salaryReminder',{member:2,month:'2024-02'},409);
 await call(2,'claimSalary',{...upi,qr:'data:image/jpeg;base64,AAAA'},400);
 await call(2,'claimSalary',upi);
 await call(2,'claimSalary',upi,409);
 await call(2,'archivedClaim',{...cash,member:3,month:'2024-02'},403);
 await call(1,'archivedClaim',{...cash,member:2,month:'2024-02'},409);
 await call(1,'archivedClaim',{...cash,member:3,month:'2024-02'});
 assert.equal(db.prepare('SELECT active FROM users WHERE id=3').get().active,0);
 const admin=await call(1,'state');
 assert.ok(!JSON.stringify(admin).includes('data:image'));
 const qrPath='salary-qr?id='+admin.claims.find(c=>c.preference==='UPI').id;
 await call(2,qrPath,undefined,403);
 assert.match((await call(1,qrPath)).qr,/^data:image/);
 const payments=admin.payroll.filter(r=>r.month==='2024-02').map(r=>({id:r.claim_id,paise:r.paise,reference:'UTR-'+r.member,date:today,method:r.member===2?'UPI':'Cash'}));
 assert.equal(payments.length,2);
 await call(1,'markSalaryPaid',{payments:payments.map(p=>({...p,method:'Cash'}))},409);
 assert.match((await call(1,qrPath)).qr,/^data:image/);
 const path='salary-sheet?pending=1&month=2024-02';
 await call(2,path,undefined,403);
 async function sheet(){
  const book=new ExcelJS.Workbook();
  await book.xlsx.load(await (await api(1,path)).arrayBuffer());
  return book.worksheets[0];
 }
 const pending=await sheet();
 assert.equal(pending.rowCount,3);
 assert.ok(pending.getColumn(16).values.includes('UPI'));
 await call(1,'markSalaryPaid',{payments:payments.map(p=>({...p,reference:'DUPL'}))},409);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM salary_payments').get().n,0);
 await call(1,'markSalaryPaid',{payments:[{...payments[0],date:'2000-01-01'}]},400);
 await call(1,'markSalaryPaid',{payments});
 await call(1,qrPath,undefined,404);
 assert.equal((await sheet()).rowCount,1);
 const paid=(await call(2,'state')).claims.find(c=>c.months.includes('2024-02'));
 assert.equal(paid.reference,'UTR-2');
 assert.equal(paid.paidOn,today);
 assert.equal(paid.amount,5);
 const draft={mode:'preview',member:2,month:'2024-02'};
 await call(2,'salary-report',draft,403);
 assert.ok((await call(1,'salary-report',draft)).pdf.startsWith('JVBER'));
 assert.equal(db.prepare('SELECT COUNT(*) n FROM salary_reports').get().n,0);
 await call(2,'salary-report',{id:payments.find(p=>p.id!==paid.id).id,mode:'download'},404);
 await call(2,'salary-report',{id:paid.id,mode:'send'},403);
 await call(1,'salary-report',{id:paid.id,mode:'save',receipt:'garbage'},400);
 await call(1,'salary-report',{id:paid.id,mode:'save',note:'Thank you'});
 await call(1,'salary-report',{id:paid.id,mode:'save'},409);
 const saved=await call(2,'salary-report',{id:paid.id,mode:'download'});
 assert.ok(saved.pdf.startsWith('JVBER'));
 assert.equal(saved.pdf,db.prepare('SELECT pdf FROM salary_reports').get().pdf);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM pr_notifications WHERE kind='salary' AND member=2").get().n,4);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM salary_claims WHERE status='Paid'").get().n,2);
 assert.equal(db.prepare("SELECT SUM(paise) total FROM salary_months").get().total,1075);
});

test('salary opening and reminder are deduplicated across job runs',async t=>{
 const {db,close}=await studio();
 t.after(close);
 db.exec("INSERT INTO salary_months VALUES(2,'2026-12',1,250)");
 const adapter={get:(sql,...args)=>db.prepare(sql).get(...args),all:(sql,...args)=>db.prepare(sql).all(...args)};
 const titles=[];
 const notices={enqueue(member,kind,title,message,{batch}){
  titles.push(title);
  db.prepare('INSERT INTO pr_notifications(id,member,kind,title,message,batch,created) VALUES(?,?,?,?,?,?,1)').run(batch,member,kind,title,message,batch);
 }};
 db.exec("INSERT INTO studio_settings(name) VALUES('salary_claims_paused')");
 await remind(adapter,notices,'2027-01-02');
 assert.deepEqual(titles,[]);
 db.exec("DELETE FROM studio_settings WHERE name='salary_claims_paused'");
 await remind(adapter,notices,'2027-01-01');
 assert.deepEqual(titles,[]);
 await remind(adapter,notices,'2027-01-02');
 assert.deepEqual(titles,['Salary available']);
 for(const day of ['02','03','04','05','06','06','07'])await remind(adapter,notices,'2027-01-'+day);
 assert.deepEqual(titles,['Salary available','Salary claim reminder']);
});

test('late approval does not alter paid history and reconciles to member projects and Finance',async t=>{
 const {db,api,today,close}=await studio();
 t.after(close);
 db.exec(`INSERT INTO salary_months VALUES(2,'2024-01',1,250);
 INSERT INTO salary_claims VALUES('historic',2,'2024-02-01','Paid','Bank','Holder','12345678','TEST0000123','Branch');
 INSERT INTO salary_claim_months VALUES(2,'2024-01','historic',1,250);
 INSERT INTO tasks(id,campaign,member,portal,title,due) VALUES(1,10,2,'Medium','Blog','2024-01-31');
 INSERT INTO submissions(task,link,canonical,summary,created) VALUES(1,'a','a','','2024-01-28 13:00:00');`);
 const review=await api(1,'review',{submission:1,status:'Approved'});
 assert.equal(review.status,200);
 const member=await (await api(2,'state')).json();
 assert.equal(member.claims[0].status,'Paid');
 assert.equal(member.claims[0].reference,null);
 assert.equal(member.claims[0].amount,2.5);
 const month=today.slice(0,7);
 assert.equal(member.salaryProjects[0].month,month);
 assert.equal(member.salaryProjects[0].paise,250);
 assert.equal(member.salary.find(r=>r.month===month).amount,2.5);
 const finance=await (await api(1,'finance?project=10&month='+month)).json();
 assert.equal(finance.owed,250);
 assert.equal(finance.paid,0);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM salary_payments').get().n,0);
});

test('owner simulation, receipt, private delivery and duplicate protection',async t=>{
 const {db,close,today}=await studio();
 t.after(close);
 const calls=[];
 const previous=process.env.RESEND_API_KEY;
 process.env.RESEND_API_KEY='mock-only';
 t.after(()=>{if(previous===undefined)delete process.env.RESEND_API_KEY;else process.env.RESEND_API_KEY=previous;});
 t.mock.method(globalThis,'fetch',async(url,{body})=>{
  calls.push(JSON.parse(body));
  return Response.json({id:'mock'});
 });
 const adapter={get:(sql,...a)=>db.prepare(sql).get(...a),all:(sql,...a)=>db.prepare(sql).all(...a),
  run:(sql,...a)=>db.prepare(sql).run(...a),transaction:fn=>fn()};
 const month=today.slice(0,7);
 db.prepare('INSERT INTO salary_months VALUES(2,?,2,500)').run(month);
 db.exec(`INSERT INTO tasks(id,campaign,member,portal,title,due) VALUES
 (1,10,2,'Medium','Article','2024-01-31'),(2,10,3,'Medium','Private article','2024-01-31');
 INSERT INTO engagement_tasks(id,campaign,member,task_key,title,portal,target_url,due) VALUES
 (1,10,2,'post','Promotion','Instagram','https://instagram.com/p/test','2024-01-31'),
 (2,10,3,'post','Other member','Instagram','https://instagram.com/p/test','2024-01-31');`);
 for(const period of [month,'2024-01']){
  for(const member of [1,2]){
   const key=period+member;
   db.prepare("INSERT INTO submissions(task,link,canonical,summary,status,approved_month) VALUES(?,?,?,'','Approved',?)").run(member,key,key,period);
   db.prepare("INSERT INTO engagement_submissions(task,format,evidence,evidence_hash,username,status,approved_month,awarded_paise) VALUES(?,'screenshot','private',?,?,'Approved',?,250)").run(member,key,'handle'+key,period);
  }
 }
 db.prepare("INSERT INTO submissions(task,link,canonical,summary,status,approved_month) VALUES(1,'reject','reject','','Rejected',?)").run(month);
 const owner={role:'admin',owner:true,email:'owner@example.com'};
 const test={mode:'test',member:2,month,to:'ignored@example.com',receipt:'data:image/png;base64,'+readFileSync(new URL('../src/pr/report-logo.png',import.meta.url)).toString('base64')};
 await assert.rejects(salaryReport(adapter,{...owner,owner:false},test,today));
 assert.equal((await salaryReport(adapter,owner,test,today)).delivery,'accepted');
 assert.deepEqual(calls[0].to,[owner.email]);
 assert.match(calls[0].subject,/TEST/);
 assert.match(calls[0].text,/5\.00/);
 async function verifyWorkbook(call,period){
  const files=call.attachments;
  assert.equal(files.length,2);
  assert.match(files[1].filename,/xlsx$/);
  const book=new ExcelJS.Workbook();
  await book.xlsx.load(Buffer.from(files[1].content,'base64'));
  assert.deepEqual(book.worksheets.map(ws=>ws.name),['Summary',period]);
  const ws=book.getWorksheet(period);
  assert.equal(ws.rowCount,4);
  assert.deepEqual([ws.getCell('B2').value,ws.getCell('B3').value].sort(),['Article','Promotion']);
  assert.ok([ws.getCell('D2').value,ws.getCell('D3').value].includes('handle'+period+'1'));
  assert.equal(ws.getCell('G4').result,5);
  assert.equal(book.getWorksheet('Summary').getCell('C6').result,5);
 }
 await verifyWorkbook(calls[0],month);
 assert.equal(db.prepare('SELECT count(*) n FROM salary_reports').get().n,0);
 db.exec("INSERT INTO salary_claims(claim_id,member,claimed_on,status,bank,holder,account_number,ifsc,branch) VALUES('demo',2,'2024-02-04','In progress','b','h','12345','f','a');INSERT INTO salary_claim_months(member,month,claim_id,approved,paise) VALUES(2,'2024-01','demo',2,500)");
 const data={mode:'send',id:'demo',to:owner.email};
 await assert.rejects(salaryReport(adapter,owner,data,today));
 db.exec("UPDATE salary_claims SET status='Paid'");
 db.exec("UPDATE salary_claim_months SET paise=501 WHERE claim_id='demo'");
 await assert.rejects(salaryReport(adapter,owner,data,today),/does not match/);
 db.exec("UPDATE salary_claim_months SET paise=500,approved=3 WHERE claim_id='demo'");
 await assert.rejects(salaryReport(adapter,owner,data,today),/does not match/);
 db.exec("UPDATE salary_claim_months SET approved=2 WHERE claim_id='demo'");
 const results=await Promise.allSettled([1,2].map(()=>salaryReport(adapter,owner,data,today)));
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
 assert.equal(calls.length,2);
 assert.deepEqual(calls[1].to,['riya@example.com']);
 await verifyWorkbook(calls[1],'2024-01');
 await salaryReport(adapter,owner,{...test,attachExcel:false},today);
 assert.equal(calls[2].attachments.length,1);
 await assert.rejects(salaryReport(adapter,{role:'team',id:2},{...test,mode:'previewExcel'},today),/Access denied/);
 db.prepare('UPDATE engagement_submissions SET awarded_paise=375 WHERE approved_month=? AND task=1').run(month);
 db.prepare('UPDATE salary_months SET paise=625 WHERE member=2 AND month=?').run(month);
 const preview=await salaryReport(adapter,owner,{...test,mode:'previewExcel'},today);
 const workbook=new ExcelJS.Workbook();
 await workbook.xlsx.load(Buffer.from(preview.xlsx,'base64'));
 assert.equal(workbook.getWorksheet('Summary').getCell('C6').result,6.25);
 assert.equal(calls.length,3);
 assert.equal(calls[1].attachments[0].content,db.prepare('SELECT pdf FROM salary_reports').get().pdf);
});
