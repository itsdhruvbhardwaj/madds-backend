import {test} from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import {studio} from '../test-support/studio.mjs';
import {workMonth,lastClosed,remind} from '../src/pr/payroll.mjs';

test('IST month boundary, grace period and late credits across a year',()=>{
 assert.equal(lastClosed('2027-01-03'),'2026-11');
 assert.equal(lastClosed('2027-01-04'),'2026-12');
 assert.equal(workMonth('2026-12-31 18:29:59','2027-01-03'),'2026-12');
 assert.equal(workMonth('2026-12-31 18:30:00','2027-01-03'),'2027-01');
 assert.equal(workMonth('2026-12-31 18:29:59','2027-01-04'),'2027-01');
 assert.equal(workMonth('2026-11-30 10:20:00','2027-01-01'),'2027-01');
});

test('archived assistance, saved accounts, partial failures, exports and history',async t=>{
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
 const bank={month:'2024-01',bank:'HDFC Bank',holder:'Test',accountNumber:'001234567890',ifsc:'HDFC0000001',branch:'Demo'};
 await call(2,'claimSalary',{...bank,month:today.slice(0,7)},409);
 await call(2,'claimSalary',{...bank,expectedPaise:251},409);
 await call(2,'claimSalary',bank);
 const member=await call(2,'state');
 assert.equal(member.reuseBank.ending,'7890');
 assert.equal(member.payroll,undefined);
 assert.ok(!JSON.stringify(member).includes(bank.accountNumber));
 const reuse=member.reuseBank.id;
 await call(2,'claimSalary',{month:'2024-02',reuse:'wrong'},409);
 await call(1,'salaryReminder',{member:2,month:'2024-02'});
 await call(1,'salaryReminder',{member:2,month:'2024-02'},409);
 await call(2,'claimSalary',{month:'2024-02',reuse});
 await call(2,'claimSalary',{month:'2024-02',reuse},409);
 await call(2,'archivedClaim',{...bank,member:3,month:'2024-02'},403);
 await call(1,'archivedClaim',{...bank,member:2,month:'2024-02'},409);
 await call(1,'archivedClaim',{...bank,member:3,month:'2024-02',accountNumber:'0000000123'});
 assert.equal(db.prepare('SELECT active FROM users WHERE id=3').get().active,0);
 const admin=await call(1,'state');
 assert.ok(!JSON.stringify(admin).includes(bank.accountNumber));
 const payments=admin.payroll.filter(r=>r.month==='2024-02').map(r=>({id:r.claim_id,paise:r.paise,reference:'UTR-'+r.member,date:today,method:'Bank transfer'}));
 assert.equal(payments.length,2);
 const path='salary-sheet?pending=1&month=2024-02';
 await call(2,path,undefined,403);
 async function sheet(){
  const book=new ExcelJS.Workbook();
  await book.xlsx.load(await (await api(1,path)).arrayBuffer());
  return book.worksheets[0];
 }
 const pending=await sheet();
 assert.equal(pending.rowCount,3);
 assert.ok(pending.getColumn(10).values.includes(bank.accountNumber));
 await call(1,'markSalaryPaid',{payments:payments.map(p=>({...p,reference:'DUPL'}))},409);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM salary_payments').get().n,0);
 await call(1,'markSalaryPaid',{payments:[{...payments[0],date:'2000-01-01'}]},400);
 await call(1,'markSalaryPaid',{payments});
 assert.equal((await sheet()).rowCount,1);
 const paid=(await call(2,'state')).claims.find(c=>c.months.includes('2024-02'));
 assert.equal(paid.reference,'UTR-2');
 assert.equal(paid.paidOn,today);
 assert.equal(paid.amount,5);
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
 for(const day of ['03','04','04','05','06','06','07'])await remind(adapter,notices,'2027-01-'+day);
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
