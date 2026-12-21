export const financeSchema=`CREATE TABLE IF NOT EXISTS project_transactions(
 entry_id TEXT PRIMARY KEY,
 campaign INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
 kind TEXT NOT NULL CHECK(kind IN ('receipt','expense')),
 paise BIGINT NOT NULL CHECK(paise>0),
 posted_on TEXT NOT NULL,
 note TEXT NOT NULL,
 created_by INTEGER NOT NULL REFERENCES users(id),
 voided_on TEXT,
 voided_by INTEGER REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS project_transactions_date ON project_transactions(campaign,posted_on);`;

function fail(message,status=400){
 throw Object.assign(new Error(message),{status});
}

async function projectId(db,viewer,value){
 if(viewer.role!=='admin')fail('Admin access required.',403);
 const id=Number(value);
 if(!Number.isSafeInteger(id)||id<1)fail('Choose a project.');
 if(!await db.get('SELECT id FROM campaigns WHERE id=?',id))fail('Project unavailable.',404);
 return id;
}

export async function recordTransaction(db,viewer,data,today){
 const id=await projectId(db,viewer,data.campaign);
 const {entryId,kind,postedOn,amount}=data;
 if(typeof entryId!=='string'||!/^[0-9a-f-]{36}$/i.test(entryId))fail('Invalid transaction reference.');
 if(!['receipt','expense'].includes(kind))fail('Choose a client payment or expense.');
 if(typeof postedOn!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(postedOn)||!Number.isFinite(Date.parse(postedOn))||
    new Date(postedOn).toISOString().slice(0,10)!==postedOn||postedOn>today)fail('Enter a valid transaction date up to today.');
 if(!/^\d{1,10}(\.\d{1,2})?$/.test(String(amount))||Number(amount)<=0)fail('Enter a positive amount in rupees with up to two decimal places.');
 const paise=Math.round(Number(amount)*100);
 const note=typeof data.note==='string'?data.note.trim():'';
 if(note.length>200||(!note&&kind==='expense'))fail('Describe the expense in 1 to 200 characters.');
 const result=await db.run(`INSERT INTO project_transactions(entry_id,campaign,kind,paise,posted_on,note,created_by)
  VALUES(?,?,?,?,?,?,?) ON CONFLICT(entry_id) DO NOTHING`,entryId,id,kind,paise,postedOn,note,viewer.id);
 if(!result.changes)fail('This entry has already been saved. Refresh Finance to view it.',409);
}

export async function voidTransaction(db,viewer,data,today){
 const id=await projectId(db,viewer,data.campaign);
 const result=await db.run('UPDATE project_transactions SET voided_on=?,voided_by=? WHERE entry_id=? AND campaign=? AND voided_on IS NULL',
  today,viewer.id,data.entryId,id);
 if(!result.changes)fail('That entry is unavailable or already voided.',409);
}

export async function projectFinance(db,viewer,value,day=null,month=null){
 if(month!==null&&(day!==null||!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)))fail('Choose a valid salary month.');
 if(day!==null&&(!/^\d{4}-\d{2}-\d{2}$/.test(day)||!Number.isFinite(Date.parse(day))||new Date(day).toISOString().slice(0,10)!==day))fail('Choose a valid expense date.');
 // Submission timestamps are stored as UTC text. Compare against the half-open IST day.
 const bounds=month?[month]:day?[0,86400000].map(offset=>new Date(Date.parse(day)-19800000+offset).toISOString().slice(0,19).replace('T',' ')):[];
 const workDate=month?' AND s.approved_month=?':day?' AND s.created>=? AND s.created<?':'';

 const all=value==='all';
 if(viewer.role!=='admin')fail('Admin access required.',403);
 const id=all?null:await projectId(db,viewer,value);
 const projectWhere=column=>all?'1=1':column+'=?';
 const projectArgs=all?[]:[id];
 const entries=await db.all(`SELECT e.entry_id,e.campaign,p.title AS project_name,e.kind,e.paise,e.posted_on,e.note,e.voided_on,u.name AS author,v.name AS voided_by
  FROM project_transactions e JOIN campaigns p ON p.id=e.campaign JOIN users u ON u.id=e.created_by LEFT JOIN users v ON v.id=e.voided_by
  WHERE ${projectWhere('e.campaign')}${month?' AND substr(e.posted_on,1,7)=?':day?' AND e.posted_on=?':''} ORDER BY e.posted_on DESC,e.entry_id DESC`,...projectArgs,...(month?[month]:day?[day]:[]));
 let received=0,expenses=0;
 for(const entry of entries){
  entry.paise=Number(entry.paise);
  if(entry.voided_on)continue;
  if(entry.kind==='receipt')received+=entry.paise;
  else expenses+=entry.paise;
 }
 // Claims cover a member-month. Attribute only approved rows in the selected scope.
 const costs=await db.all(`WITH work AS (
  SELECT t.member,s.approved_month,250 AS paise,1 AS is_link
   FROM submissions s JOIN tasks t ON t.id=s.task WHERE ${projectWhere('t.campaign')} AND s.status='Approved'${workDate}
  UNION ALL
  SELECT t.member,s.approved_month,COALESCE(s.awarded_paise,250) AS paise,0 AS is_link
   FROM engagement_submissions s JOIN engagement_tasks t ON t.id=s.task WHERE ${projectWhere('t.campaign')} AND s.status='Approved'${workDate}
 )
 SELECT u.name,SUM(w.is_link) AS links,COUNT(*)-SUM(w.is_link) AS proofs,SUM(w.paise) AS earned,
  SUM(CASE WHEN c.status='Paid' THEN w.paise ELSE 0 END) AS paid
 FROM work w JOIN users u ON u.id=w.member
 LEFT JOIN salary_claim_months m ON m.member=w.member AND m.month=w.approved_month
 LEFT JOIN salary_claims c ON c.claim_id=m.claim_id AND c.member=w.member
  GROUP BY w.member,u.name ORDER BY u.name`,...projectArgs,...bounds,...projectArgs,...bounds);
 let earned=0,paid=0;
 for(const row of costs){
  for(const key of ['links','proofs','earned','paid'])row[key]=Number(row[key]);
  earned+=row.earned;
  paid+=row.paid;
 }
 const months=await db.all(`SELECT approved_month AS period FROM submissions WHERE status='Approved'
  UNION SELECT approved_month AS period FROM engagement_submissions WHERE status='Approved'
  UNION SELECT substr(posted_on,1,7) AS period FROM project_transactions ORDER BY period DESC`);
 return {months:months.map(row=>row.period).filter(Boolean),entries,costs,received,expenses,earned,paid,owed:earned-paid,spent:expenses+paid,
  cash:received-expenses-paid,remaining:received-expenses-earned};
}
