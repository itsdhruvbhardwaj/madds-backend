import {randomUUID} from 'node:crypto';
import {fail,field} from '../shared/http.mjs';
import {projectEarnings,payrollRows,lastClosed} from './payroll.mjs';
import {configuration} from './team-mail.mjs';
import {statement,money} from './salary-pdf.mjs';

export const reportSchema='CREATE TABLE IF NOT EXISTS salary_reports('+
 'claim_id TEXT PRIMARY KEY REFERENCES salary_claims(claim_id),'+
 'pdf TEXT NOT NULL, note TEXT NOT NULL, recipient TEXT NOT NULL,'+
 'delivery TEXT NOT NULL, attempt TEXT NOT NULL, updated TEXT NOT NULL)';

// Only select fields intended for the member. Never include internal review data.
async function approvals(db,periods,draft){
 const {member,name}=periods[0];
 const months=[];
 for(const period of periods){
  const {month}=period;
  if(period.member!==member||!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))fail('Invalid claim period.',409);
  const rows=await db.all(`
   SELECT c.title AS project,t.title,t.portal,NULL AS username,s.created,250 AS paise,s.id AS proof_id
   FROM submissions s JOIN tasks t ON t.id=s.task JOIN campaigns c ON c.id=t.campaign
   WHERE t.member=? AND s.approved_month=? AND s.status='Approved'
   UNION ALL
   SELECT c.title,t.title,t.portal,s.username,s.created,COALESCE(s.awarded_paise,250),s.id
   FROM engagement_submissions s JOIN engagement_tasks t ON t.id=s.task JOIN campaigns c ON c.id=t.campaign
   WHERE t.member=? AND s.approved_month=? AND s.status='Approved'
   ORDER BY created,proof_id`,member,month,member,month);
  const total=rows.reduce((sum,r)=>sum+Number(r.paise),0);
  if(!rows.length||rows.length!==Number(period.approved)||!Number.isSafeInteger(total)||total!==Number(period.paise)){
   fail('Approval count or amount does not match the salary statement for '+month+'. Email not sent. Check payroll records.',409);
  }
  months.push({month,rows,total});
 }
 const {approvalWorkbook}=await import('./member-report.mjs');
 return approvalWorkbook(name,months,draft);
}

async function send(to,subject,text,pdf,key,xlsx){
 const attachments=[{filename:'Madds-Salary.pdf',content:pdf}];
 if(xlsx)attachments.push({filename:'Madds-Approvals.xlsx',content:xlsx});
 const sender=configuration();
 if(!sender.ready)return 'failed';
 try{
  const res=await fetch('https://api.resend.com/emails',{
   method:'POST',signal:AbortSignal.timeout(15000),
   headers:{Authorization:'Bearer '+process.env.RESEND_API_KEY.trim(),'Content-Type':'application/json','Idempotency-Key':'payroll/'+key},
   body:JSON.stringify({from:sender.name+' <'+sender.email+'>',to:[to],reply_to:sender.defaultReplyTo,subject,text,
    attachments})
  });
  if(res.ok&&(await res.json()).id)return 'accepted';
  if(res.status>=400&&res.status<500&&![408,409].includes(res.status))return 'failed';
 }catch{}
 return 'unconfirmed';
}

export async function salaryReport(db,user,data,today){
 const {mode,receipt}=data;
 const admin=user.role==='admin';
 const preview=['preview','test','previewExcel'].includes(mode);
 if(!['preview','test','previewExcel','download','save','send','resend'].includes(mode))fail('Unknown report action.');
 if((preview&&!user.owner)||(!admin&&mode!=='download'))fail('Access denied.',403);
 if(mode==='download'&&(receipt||data.note))fail('Downloads cannot modify statements.');
 let periods,payment,stored,id;
 if(preview){
  periods=(await payrollRows(db)).filter(r=>String(r.member)===String(data.member)&&r.month===data.month);
 }else{
  id=field(data.id,'Claim',100);
  periods=await db.all('SELECT u.name,u.email,c.member,m.month,m.approved,m.paise,p.paid_on,p.method,p.reference '+
   'FROM salary_claims c JOIN users u ON u.id=c.member JOIN salary_claim_months m ON c.claim_id=m.claim_id AND m.member=c.member '+
   "LEFT JOIN salary_payments p ON p.claim_id=c.claim_id WHERE c.claim_id=? AND c.status='Paid'"+
   (admin?'':' AND c.member=?')+' ORDER BY m.month',id,...(admin?[]:[user.id]));
  payment=periods[0];
  if(payment)stored=await db.get('SELECT * FROM salary_reports WHERE claim_id=?',id);
 }
 if(!periods.length)fail('No matching earnings or paid claim.',404);
 const {name,email,member}=periods[0];
 if(stored&&mode==='download')return {pdf:stored.pdf};
 if(stored&&(mode==='save'||receipt||data.note))fail('Statement already saved. Refresh payroll.',409);
 const note=stored?.note??(data.note?field(data.note,'Message',500):'');
 const draft=preview?(data.month>lastClosed(today)?'DRAFT - Month in progress':'DRAFT - Test only'):'';
 const includeExcel=mode==='previewExcel'||(['send','resend','test'].includes(mode)&&data.attachExcel!==false);
 const xlsx=includeExcel?await approvals(db,periods,draft):null;
 if(mode==='previewExcel')return {xlsx};
 const pdf=stored?.pdf??await statement({name,periods,projects:await projectEarnings(db,member),payment,draft,receipt});
 if(['preview','download'].includes(mode))return {pdf};
 const write=(...args)=>db.transaction(()=>db.run(...args));
 const attempt=randomUUID(),now=new Date().toISOString();
 if(!preview){
  if(stored){
   if(stored.recipient!==email)fail('Member email changed. Verify the address before sending.',409);
   if(data.attempt!==stored.attempt||(stored.delivery==='sending'&&Date.now()-Date.parse(stored.updated)<120000)||
      (['accepted','unconfirmed','sending'].includes(stored.delivery)&&mode!=='resend'))fail('Check the latest delivery status before resending.',409);
   const lock=await write("UPDATE salary_reports SET delivery='sending',attempt=?,updated=? WHERE claim_id=? AND attempt=?",attempt,now,id,stored.attempt);
   if(!lock.changes)fail('Report already being processed.',409);
  }else{
   const saved=await write('INSERT INTO salary_reports(claim_id,pdf,note,recipient,delivery,attempt,updated) '+
    'VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING',id,pdf,note,email,mode==='save'?'saved':'sending',attempt,now);
   if(!saved.changes)fail('Statement already created. Refresh payroll.',409);
   if(mode==='save')return {delivery:'saved'};
  }
 }
 const amount=money(periods.reduce((s,p)=>s+Number(p.paise),0));
 const months=periods.map(p=>p.month).join(', ');
 const subject=(preview?'[TEST] ':'')+'Madds Socials | Salary statement '+months;
 const text=[preview?'TEST ONLY - No payment was made by this preview.':'','Hi '+name+',',
  (preview?'Simulated payment':'Recorded salary payment')+' for '+months+' — '+amount+'.',
  payment?.paid_on?[payment.paid_on,payment.method,payment.reference].join(' | '):'',note,
  xlsx?'Your statement and monthly approval breakdown are attached.':'Your detailed statement is attached.','Team Madds Socials'].filter(Boolean).join('\n\n');
 const delivery=await send(preview?user.email:email,subject,text,pdf,attempt,xlsx);
 if(!preview)await write('UPDATE salary_reports SET delivery=?,updated=? WHERE claim_id=? AND attempt=?',delivery,new Date().toISOString(),id,attempt);
 return {delivery};
}
